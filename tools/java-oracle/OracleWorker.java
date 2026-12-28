import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.FileObject;
import javax.tools.ForwardingJavaFileManager;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileManager;
import javax.tools.JavaFileObject;
import javax.tools.SimpleJavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

/**
 * Persistent Warm OpenJDK 25 Differential Oracle Worker (dev/test-only).
 *
 * Speaks NDJSON over stdin/stdout, compiles Java source completely in-memory
 * via `ToolProvider.getSystemJavaCompiler()` + `ForwardingJavaFileManager`,
 * and executes in an isolated `ByteArrayClassLoader` with zero disk writes.
 */
public final class OracleWorker {
  private static final PrintStream PROTOCOL_OUT = System.out;

  public static void main(String[] args) throws Exception {
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    if (compiler == null) {
      PROTOCOL_OUT.println("{\"fatal\":\"No system JavaCompiler available\"}");
      PROTOCOL_OUT.flush();
      System.exit(1);
    }

    BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
      Thread t = new Thread(r, "oracle-exec");
      t.setDaemon(true);
      return t;
    });

    try {
      String line;
      while ((line = reader.readLine()) != null) {
        String trimmed = line.trim();
        if (trimmed.isEmpty()) continue;
        long startNs = System.nanoTime();
        Map<String, Object> req = parseJsonObject(trimmed);
        String id = String.valueOf(req.getOrDefault("id", "0"));
        String release = String.valueOf(req.getOrDefault("release", "21"));
        String mainClass = String.valueOf(req.getOrDefault("mainClass", "Main"));
        long timeoutMs = toLong(req.get("timeoutMs"), 3000L);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> files = (List<Map<String, Object>>) req.get("files");

        String responseJson = handleCase(compiler, executor, id, release, mainClass, timeoutMs, files, startNs);
        PROTOCOL_OUT.println(responseJson);
        PROTOCOL_OUT.flush();
      }
    } finally {
      executor.shutdownNow();
    }
  }

  private static String handleCase(
      JavaCompiler compiler,
      ExecutorService executor,
      String id,
      String release,
      String mainClass,
      long timeoutMs,
      List<Map<String, Object>> files,
      long startNs) {
    DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
    StandardJavaFileManager stdFm = compiler.getStandardFileManager(diagnostics, Locale.ROOT, StandardCharsets.UTF_8);
    InMemoryFileManager memFm = new InMemoryFileManager(stdFm);

    List<JavaFileObject> sources = new ArrayList<>();
    if (files != null) {
      for (Map<String, Object> f : files) {
        String name = String.valueOf(f.get("name"));
        String content = String.valueOf(f.get("source"));
        sources.add(new InMemorySource(name, content));
      }
    }

    // With debug information the text of a NullPointerException names the variable, as in a school IDE.
    List<String> options = List.of("--release", release, "-Xlint:none", "-g", "-Xmaxerrs", "100000");
    JavaCompiler.CompilationTask task = compiler.getTask(null, memFm, diagnostics, options, null, sources);
    boolean compiled = Boolean.TRUE.equals(task.call());

    List<String> diagMessages = new ArrayList<>();
    for (Diagnostic<? extends JavaFileObject> d : diagnostics.getDiagnostics()) {
      if (d.getKind() == Diagnostic.Kind.ERROR) {
        diagMessages.add("line " + d.getLineNumber() + ": " + d.getCode() + ": " + d.getMessage(Locale.ROOT));
      }
    }

    try {
      memFm.close();
    } catch (IOException ignored) {
    }

    if (!compiled) {
      double elapsedMs = (System.nanoTime() - startNs) / 1_000_000.0;
      return buildResponse(id, false, diagMessages, "", null, null, elapsedMs);
    }

    ByteArrayOutputStream captured = new ByteArrayOutputStream();
    PrintStream captureStream = new PrintStream(captured, true, StandardCharsets.UTF_8);
    PrintStream prevOut = System.out;
    String exceptionName = null;
    String exceptionMessage = null;

    Map<String, byte[]> bytecodeMap = memFm.getClassBytes();
    Callable<Void> runTask = () -> {
      ByteArrayClassLoader loader = new ByteArrayClassLoader(bytecodeMap);
      Class<?> cls = loader.loadClass(mainClass);
      invokeEntry(cls);
      return null;
    };

    try {
      System.setOut(captureStream);
      Future<Void> future = executor.submit(runTask);
      try {
        future.get(timeoutMs, TimeUnit.MILLISECONDS);
      } catch (TimeoutException te) {
        future.cancel(true);
        exceptionName = "TimeoutException";
        exceptionMessage = "Execution exceeded " + timeoutMs + "ms";
      } catch (ExecutionException ee) {
        Throwable cause = ee.getCause();
        if (cause instanceof InvocationTargetException ite && ite.getCause() != null) {
          cause = ite.getCause();
        }
        exceptionName = cause != null ? cause.getClass().getSimpleName() : "RuntimeException";
        exceptionMessage = cause != null ? cause.getMessage() : null;
      } catch (InterruptedException ie) {
        Thread.currentThread().interrupt();
        exceptionName = "InterruptedException";
        exceptionMessage = ie.getMessage();
      }
    } finally {
      captureStream.flush();
      System.setOut(prevOut);
    }

    String stdout = captured.toString(StandardCharsets.UTF_8);
    double elapsedMs = (System.nanoTime() - startNs) / 1_000_000.0;
    return buildResponse(id, true, diagMessages, stdout, exceptionName, exceptionMessage, elapsedMs);
  }

  private static void invokeEntry(Class<?> cls) throws Exception {
    Method m = null;
    boolean takesArgs = false;
    try {
      m = cls.getDeclaredMethod("main", String[].class);
      takesArgs = true;
    } catch (NoSuchMethodException ignored) {
      try {
        m = cls.getDeclaredMethod("main");
        takesArgs = false;
      } catch (NoSuchMethodException e) {
        throw new NoSuchMethodException("No main method found in " + cls.getName());
      }
    }
    m.setAccessible(true);
    Object receiver = null;
    if (!Modifier.isStatic(m.getModifiers())) {
      Constructor<?> ctor = cls.getDeclaredConstructor();
      ctor.setAccessible(true);
      receiver = ctor.newInstance();
    }
    if (takesArgs) {
      m.invoke(receiver, (Object) new String[0]);
    } else {
      m.invoke(receiver);
    }
  }

  private static final class InMemorySource extends SimpleJavaFileObject {
    private final String code;

    InMemorySource(String fileName, String code) {
      super(URI.create("string:///" + fileName), Kind.SOURCE);
      this.code = code;
    }

    @Override
    public CharSequence getCharContent(boolean ignoreEncodingErrors) {
      return code;
    }
  }

  private static final class InMemoryClassOutput extends SimpleJavaFileObject {
    private final ByteArrayOutputStream baos = new ByteArrayOutputStream();

    InMemoryClassOutput(String className) {
      super(URI.create("mem:///" + className.replace('.', '/') + Kind.CLASS.extension), Kind.CLASS);
    }

    @Override
    public OutputStream openOutputStream() {
      return baos;
    }

    byte[] toByteArray() {
      return baos.toByteArray();
    }
  }

  private static final class InMemoryFileManager extends ForwardingJavaFileManager<JavaFileManager> {
    private final Map<String, InMemoryClassOutput> outputs = new HashMap<>();

    InMemoryFileManager(JavaFileManager fileManager) {
      super(fileManager);
    }

    @Override
    public JavaFileObject getJavaFileForOutput(
        Location location, String className, JavaFileObject.Kind kind, FileObject sibling) {
      InMemoryClassOutput out = new InMemoryClassOutput(className);
      outputs.put(className, out);
      return out;
    }

    Map<String, byte[]> getClassBytes() {
      Map<String, byte[]> map = new HashMap<>();
      for (Map.Entry<String, InMemoryClassOutput> e : outputs.entrySet()) {
        map.put(e.getKey(), e.getValue().toByteArray());
      }
      return map;
    }
  }

  private static final class ByteArrayClassLoader extends ClassLoader {
    private final Map<String, byte[]> classes;

    ByteArrayClassLoader(Map<String, byte[]> classes) {
      super(OracleWorker.class.getClassLoader());
      this.classes = classes;
    }

    @Override
    protected Class<?> findClass(String name) throws ClassNotFoundException {
      byte[] bytes = classes.get(name);
      if (bytes == null) {
        throw new ClassNotFoundException(name);
      }
      return defineClass(name, bytes, 0, bytes.length);
    }
  }

  // -------------------------------------------------------------------------
  // Minimal Zero-Dependency JSON Parser & Serializer
  // -------------------------------------------------------------------------

  private static long toLong(Object val, long fallback) {
    if (val instanceof Number n) return n.longValue();
    return fallback;
  }

  private static String escapeJson(String s) {
    if (s == null) return "null";
    StringBuilder sb = new StringBuilder(s.length() + 16);
    sb.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> sb.append("\\\"");
        case '\\' -> sb.append("\\\\");
        case '\n' -> sb.append("\\n");
        case '\r' -> sb.append("\\r");
        case '\t' -> sb.append("\\t");
        case '\b' -> sb.append("\\b");
        case '\f' -> sb.append("\\f");
        default -> {
          if (c < 0x20) {
            sb.append(String.format("\\u%04x", (int) c));
          } else {
            sb.append(c);
          }
        }
      }
    }
    sb.append('"');
    return sb.toString();
  }

  private static String buildResponse(
      String id,
      boolean compiled,
      List<String> diagnostics,
      String stdout,
      String exception,
      String exceptionMessage,
      double elapsedMs) {
    StringBuilder sb = new StringBuilder();
    sb.append("{\"id\":").append(escapeJson(id));
    sb.append(",\"compiled\":").append(compiled);
    sb.append(",\"diagnostics\":[");
    for (int i = 0; i < diagnostics.size(); i++) {
      if (i > 0) sb.append(',');
      sb.append(escapeJson(diagnostics.get(i)));
    }
    sb.append("],\"stdout\":").append(escapeJson(stdout));
    sb.append(",\"exception\":").append(exception == null ? "null" : escapeJson(exception));
    sb.append(",\"exceptionMessage\":").append(exceptionMessage == null ? "null" : escapeJson(exceptionMessage));
    sb.append(String.format(Locale.ROOT, ",\"elapsedMs\":%.3f}", elapsedMs));
    return sb.toString();
  }

  private static Map<String, Object> parseJsonObject(String json) {
    JsonParser p = new JsonParser(json);
    @SuppressWarnings("unchecked")
    Map<String, Object> obj = (Map<String, Object>) p.parseValue();
    return obj;
  }

  private static final class JsonParser {
    private final String s;
    private int pos = 0;

    JsonParser(String s) {
      this.s = s;
    }

    private void skipWs() {
      while (pos < s.length() && Character.isWhitespace(s.charAt(pos))) pos++;
    }

    Object parseValue() {
      skipWs();
      if (pos >= s.length()) return null;
      char c = s.charAt(pos);
      if (c == '{') return parseObject();
      if (c == '[') return parseArray();
      if (c == '"') return parseString();
      if (c == 't') { pos += 4; return Boolean.TRUE; }
      if (c == 'f') { pos += 5; return Boolean.FALSE; }
      if (c == 'n') { pos += 4; return null; }
      return parseNumber();
    }

    private Map<String, Object> parseObject() {
      Map<String, Object> map = new HashMap<>();
      pos++; // '{'
      skipWs();
      if (pos < s.length() && s.charAt(pos) == '}') {
        pos++;
        return map;
      }
      while (pos < s.length()) {
        skipWs();
        String key = parseString();
        skipWs();
        if (pos < s.length() && s.charAt(pos) == ':') pos++;
        Object val = parseValue();
        map.put(key, val);
        skipWs();
        if (pos < s.length() && s.charAt(pos) == ',') {
          pos++;
        } else {
          if (pos < s.length() && s.charAt(pos) == '}') pos++;
          break;
        }
      }
      return map;
    }

    private List<Object> parseArray() {
      List<Object> list = new ArrayList<>();
      pos++; // '['
      skipWs();
      if (pos < s.length() && s.charAt(pos) == ']') {
        pos++;
        return list;
      }
      while (pos < s.length()) {
        list.add(parseValue());
        skipWs();
        if (pos < s.length() && s.charAt(pos) == ',') {
          pos++;
        } else {
          if (pos < s.length() && s.charAt(pos) == ']') pos++;
          break;
        }
      }
      return list;
    }

    private String parseString() {
      StringBuilder sb = new StringBuilder();
      pos++; // '"'
      while (pos < s.length()) {
        char c = s.charAt(pos++);
        if (c == '"') break;
        if (c == '\\' && pos < s.length()) {
          char esc = s.charAt(pos++);
          switch (esc) {
            case '"' -> sb.append('"');
            case '\\' -> sb.append('\\');
            case '/' -> sb.append('/');
            case 'n' -> sb.append('\n');
            case 'r' -> sb.append('\r');
            case 't' -> sb.append('\t');
            case 'b' -> sb.append('\b');
            case 'f' -> sb.append('\f');
            case 'u' -> {
              String hex = s.substring(pos, pos + 4);
              sb.append((char) Integer.parseInt(hex, 16));
              pos += 4;
            }
            default -> sb.append(esc);
          }
        } else {
          sb.append(c);
        }
      }
      return sb.toString();
    }

    private Number parseNumber() {
      int start = pos;
      while (pos < s.length()) {
        char c = s.charAt(pos);
        if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') {
          pos++;
        } else {
          break;
        }
      }
      String num = s.substring(start, pos);
      if (num.contains(".") || num.contains("e") || num.contains("E")) {
        return Double.parseDouble(num);
      }
      return Long.parseLong(num);
    }
  }
}
