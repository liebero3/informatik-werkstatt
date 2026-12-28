/**
 * Names from the public Java API documentation (`@oide/java-engine/semantics`).
 *
 * The workshop implements only part of the Java library. With these names the analyzer can
 * tell a method that exists in Java but not here from a misspelled one.
 */

const names = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).filter(Boolean));

interface JavaMethodNames {
  /** Called on an object: `text.strip()`. */
  readonly ofObjects: ReadonlySet<string>;
  /** `static`, called on the class: `Math.cbrt(x)`. */
  readonly ofClass: ReadonlySet<string>;
}

/** Public methods per class, those inherited from `Object` only under `Object`. */
const JAVA_METHODS: ReadonlyMap<string, JavaMethodNames> = new Map([
  [
    "Object",
    {
      ofObjects: names(`
        equals getClass hashCode notify notifyAll toString wait
      `),
      ofClass: names(""),
    },
  ],
  [
    "Throwable",
    {
      ofObjects: names(`
        addSuppressed fillInStackTrace getCause getLocalizedMessage getMessage getStackTrace
        getSuppressed initCause printStackTrace setStackTrace toString
      `),
      ofClass: names(""),
    },
  ],
  [
    "String",
    {
      ofObjects: names(`
        charAt chars codePointAt codePointBefore codePointCount codePoints compareTo
        compareToIgnoreCase concat contains contentEquals describeConstable endsWith
        equalsIgnoreCase formatted getBytes getChars indent indexOf intern isBlank
        isEmpty lastIndexOf length lines matches offsetByCodePoints regionMatches repeat
        replace replaceAll replaceFirst resolveConstantDesc split splitWithDelimiters
        startsWith strip stripIndent stripLeading stripTrailing subSequence substring
        toCharArray toLowerCase toUpperCase transform translateEscapes trim
      `),
      ofClass: names(`
        copyValueOf format join valueOf
      `),
    },
  ],
  [
    "Character",
    {
      ofObjects: names(`
        charValue compareTo describeConstable
      `),
      ofClass: names(`
        charCount codePointAt codePointBefore codePointCount codePointOf compare digit
        forDigit getDirectionality getName getNumericValue getType hashCode
        highSurrogate isAlphabetic isBmpCodePoint isDefined isDigit isEmoji
        isEmojiComponent isEmojiModifier isEmojiModifierBase isEmojiPresentation
        isExtendedPictographic isHighSurrogate isISOControl isIdentifierIgnorable
        isIdeographic isJavaIdentifierPart isJavaIdentifierStart isJavaLetter
        isJavaLetterOrDigit isLetter isLetterOrDigit isLowSurrogate isLowerCase
        isMirrored isSpace isSpaceChar isSupplementaryCodePoint isSurrogate
        isSurrogatePair isTitleCase isUnicodeIdentifierPart isUnicodeIdentifierStart
        isUpperCase isValidCodePoint isWhitespace lowSurrogate offsetByCodePoints
        reverseBytes toChars toCodePoint toLowerCase toString toTitleCase toUpperCase
        valueOf
      `),
    },
  ],
  [
    "Byte",
    {
      ofObjects: names(`
        byteValue compareTo describeConstable doubleValue floatValue intValue longValue
        shortValue
      `),
      ofClass: names(`
        compare compareUnsigned decode hashCode parseByte toString toUnsignedInt
        toUnsignedLong valueOf
      `),
    },
  ],
  [
    "Short",
    {
      ofObjects: names(`
        byteValue compareTo describeConstable doubleValue floatValue intValue longValue
        shortValue
      `),
      ofClass: names(`
        compare compareUnsigned decode hashCode parseShort reverseBytes toString
        toUnsignedInt toUnsignedLong valueOf
      `),
    },
  ],
  [
    "Integer",
    {
      ofObjects: names(`
        byteValue compareTo describeConstable doubleValue floatValue intValue longValue
        resolveConstantDesc shortValue
      `),
      ofClass: names(`
        bitCount compare compareUnsigned compress decode divideUnsigned expand
        getInteger hashCode highestOneBit lowestOneBit max min numberOfLeadingZeros
        numberOfTrailingZeros parseInt parseUnsignedInt remainderUnsigned reverse
        reverseBytes rotateLeft rotateRight signum sum toBinaryString toHexString
        toOctalString toString toUnsignedLong toUnsignedString valueOf
      `),
    },
  ],
  [
    "Long",
    {
      ofObjects: names(`
        byteValue compareTo describeConstable doubleValue floatValue intValue longValue
        resolveConstantDesc shortValue
      `),
      ofClass: names(`
        bitCount compare compareUnsigned compress decode divideUnsigned expand getLong
        hashCode highestOneBit lowestOneBit max min numberOfLeadingZeros
        numberOfTrailingZeros parseLong parseUnsignedLong remainderUnsigned reverse
        reverseBytes rotateLeft rotateRight signum sum toBinaryString toHexString
        toOctalString toString toUnsignedString valueOf
      `),
    },
  ],
  [
    "Double",
    {
      ofObjects: names(`
        byteValue compareTo describeConstable doubleValue floatValue intValue isInfinite
        isNaN longValue resolveConstantDesc shortValue
      `),
      ofClass: names(`
        compare doubleToLongBits doubleToRawLongBits hashCode isFinite isInfinite isNaN
        longBitsToDouble max min parseDouble sum toHexString toString valueOf
      `),
    },
  ],
  [
    "Boolean",
    {
      ofObjects: names(`
        booleanValue compareTo describeConstable
      `),
      ofClass: names(`
        compare getBoolean hashCode logicalAnd logicalOr logicalXor parseBoolean
        toString valueOf
      `),
    },
  ],
  [
    "Number",
    {
      ofObjects: names(`
        byteValue doubleValue floatValue intValue longValue shortValue
      `),
      ofClass: names(""),
    },
  ],
  [
    "Math",
    {
      ofObjects: names(""),
      ofClass: names(`
        IEEEremainder abs absExact acos addExact asin atan atan2 cbrt ceil ceilDiv
        ceilDivExact ceilMod clamp copySign cos cosh decrementExact divideExact exp
        expm1 floor floorDiv floorDivExact floorMod fma getExponent hypot incrementExact
        log log10 log1p max min multiplyExact multiplyFull multiplyHigh negateExact
        nextAfter nextDown nextUp pow powExact random rint round scalb signum sin sinh
        sqrt subtractExact tan tanh toDegrees toIntExact toRadians ulp
        unsignedMultiplyExact unsignedMultiplyHigh unsignedPowExact
      `),
    },
  ],
  [
    "System",
    {
      ofObjects: names(""),
      ofClass: names(`
        arraycopy clearProperty console currentTimeMillis exit gc getLogger
        getProperties getProperty getSecurityManager getenv identityHashCode
        inheritedChannel lineSeparator load loadLibrary mapLibraryName nanoTime
        runFinalization setErr setIn setOut setProperties setProperty setSecurityManager
      `),
    },
  ],
  [
    "IO",
    {
      ofObjects: names(""),
      ofClass: names(`
        print println readln
      `),
    },
  ],
  [
    "PrintStream",
    {
      ofObjects: names(`
        append charset checkError close flush format print printf println write
        writeBytes
      `),
      ofClass: names(""),
    },
  ],
  [
    "ArrayList",
    {
      ofObjects: names(`
        add addAll addFirst addLast clear clone contains containsAll ensureCapacity
        forEach get getFirst getLast indexOf isEmpty iterator lastIndexOf listIterator
        parallelStream remove removeAll removeFirst removeIf removeLast replaceAll
        retainAll reversed set size sort spliterator stream subList toArray trimToSize
      `),
      ofClass: names(""),
    },
  ],
  [
    "HashMap",
    {
      ofObjects: names(`
        clear clone compute computeIfAbsent computeIfPresent containsKey containsValue
        entrySet forEach get getOrDefault isEmpty keySet merge put putAll putIfAbsent
        remove replace replaceAll size values
      `),
      ofClass: names(`
        newHashMap
      `),
    },
  ],
  [
    "Comparable",
    { ofObjects: names("compareTo"), ofClass: names("") },
  ],
  [
    "Iterable",
    { ofObjects: names("forEach iterator spliterator"), ofClass: names("") },
  ],
  [
    "Iterator",
    { ofObjects: names("forEachRemaining hasNext next remove"), ofClass: names("") },
  ],
  [
    "Collection",
    {
      ofObjects: names(`
        add addAll clear contains containsAll forEach isEmpty iterator parallelStream
        remove removeAll removeIf retainAll size spliterator stream toArray
      `),
      ofClass: names(""),
    },
  ],
  [
    "Set",
    {
      ofObjects: names(`
        add addAll clear contains containsAll forEach isEmpty iterator parallelStream
        remove removeAll removeIf retainAll size spliterator stream toArray
      `),
      ofClass: names(`
        copyOf of
      `),
    },
  ],
  [
    "Map",
    {
      ofObjects: names(`
        clear compute computeIfAbsent computeIfPresent containsKey containsValue
        entrySet forEach get getOrDefault isEmpty keySet merge put putAll putIfAbsent
        remove replace replaceAll size values
      `),
      ofClass: names(`
        copyOf entry of ofEntries
      `),
    },
  ],
  [
    "Entry",
    {
      ofObjects: names(`
        getKey getValue setValue
      `),
      ofClass: names(`
        comparingByKey comparingByValue copyOf
      `),
    },
  ],
  [
    "StringBuilder",
    {
      ofObjects: names(`
        append appendCodePoint capacity charAt chars codePointAt codePointBefore
        codePointCount codePoints compareTo delete deleteCharAt ensureCapacity getChars
        indexOf insert lastIndexOf length offsetByCodePoints repeat replace reverse
        setCharAt setLength subSequence substring trimToSize
      `),
      ofClass: names(""),
    },
  ],
  [
    "Stack",
    {
      ofObjects: names(`
        add addAll addElement addFirst addLast capacity clear clone contains containsAll
        copyInto elementAt elements empty ensureCapacity firstElement forEach get
        getFirst getLast indexOf insertElementAt isEmpty iterator lastElement
        lastIndexOf listIterator parallelStream peek pop push remove removeAll
        removeAllElements removeElement removeElementAt removeFirst removeIf removeLast
        replaceAll retainAll reversed search set setElementAt setSize size sort
        spliterator stream subList toArray trimToSize
      `),
      ofClass: names(""),
    },
  ],
  [
    "Queue",
    {
      ofObjects: names(`
        add addAll clear contains containsAll element forEach isEmpty iterator offer
        parallelStream peek poll remove removeAll removeIf retainAll size spliterator
        stream toArray
      `),
      ofClass: names(""),
    },
  ],
  [
    "List",
    {
      ofObjects: names(`
        add addAll addFirst addLast clear contains containsAll forEach get getFirst
        getLast indexOf isEmpty iterator lastIndexOf listIterator parallelStream remove
        removeAll removeFirst removeIf removeLast replaceAll retainAll reversed set size
        sort spliterator stream subList toArray
      `),
      ofClass: names(`
        copyOf of
      `),
    },
  ],
  [
    "Scanner",
    {
      ofObjects: names(`
        close delimiter findAll findInLine findWithinHorizon hasNext hasNextBigDecimal
        hasNextBigInteger hasNextBoolean hasNextByte hasNextDouble hasNextFloat
        hasNextInt hasNextLine hasNextLong hasNextShort ioException locale match next
        nextBigDecimal nextBigInteger nextBoolean nextByte nextDouble nextFloat nextInt
        nextLine nextLong nextShort radix remove reset skip tokens useDelimiter
        useLocale useRadix
      `),
      ofClass: names(""),
    },
  ],
  [
    // JUnit
    "Assertions",
    {
      ofObjects: names(""),
      ofClass: names(`
        assertAll assertArrayEquals assertDoesNotThrow assertEquals assertFalse
        assertInstanceOf assertIterableEquals assertLinesMatch assertNotEquals
        assertNotNull assertNotSame assertNull assertSame assertThrows
        assertThrowsExactly assertTimeout assertTimeoutPreemptively assertTrue fail
      `),
    },
  ],
  [
    "Enum",
    {
      ofObjects: names(`
        compareTo describeConstable getDeclaringClass name ordinal
      `),
      ofClass: names(`
        valueOf
      `),
    },
  ],
]);

/**
 * The exam classes `Stack`, `Queue` and `List` share their names with Java classes but name
 * some methods differently.
 */
const NRW_METHOD_NAMES: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ["Stack", new Map([["peek", "top"], ["empty", "isEmpty"], ["add", "push"]])],
  ["Queue", new Map([["peek", "front"], ["element", "front"], ["add", "enqueue"], ["offer", "enqueue"]])],
  ["List", new Map([["add", "append"]])],
]);

/** Library classes learners meet in textbooks and online examples. */
const JAVA_CLASSES = names(`
  AbstractList AbstractMap ArrayDeque ArrayList Arrays AtomicInteger AtomicLong BiConsumer
  BiFunction BigDecimal BigInteger Boolean BufferedReader BufferedWriter Byte Callable CharSequence
  Character Charset Class Collection Collections Collectors Comparable Comparator Consumer
  Date DateTimeFormatter DecimalFormat Deque Double DoubleStream Duration EnumMap ExecutorService
  Executors File FileReader
  FileWriter Files Float Function HashMap HashSet Hashtable InputStreamReader Instant
  IntFunction IntStream Integer Iterable Iterator LinkedHashMap LinkedHashSet LinkedList
  List ListIterator LocalDate LocalDateTime LocalTime Locale Long LongStream Map Matcher Math Number
  NumberFormat Objects Optional OutputStream Path Paths Pattern Predicate PrintStream
  PrintWriter PriorityQueue Properties Queue Random Readable ReadableByteChannel
  ResourceBundle Runnable Runtime Scanner SecurityManager Set Short SimpleDateFormat Stack
  Stream StringBuffer StringBuilder StringJoiner Supplier Thread ThreadLocalRandom
  TimeUnit Timer TimerTask TreeMap TreeSet UUID UnaryOperator Vector
  AWTException ClassNotFoundException DateTimeException
  DateTimeParseException ExecutionException IllegalAccessException IllegalMonitorStateException
  InstantiationException NoSuchFieldException NoSuchFileException NoSuchMethodException
  ParseException ReflectiveOperationException SocketException SQLException StackTraceElement
  UnknownHostException URISyntaxException UTFDataFormatException
`);

/** All packages of Java that start with `java.`. */
const JAVA_PACKAGES = names(`
  applet awt awt.color awt.datatransfer awt.desktop awt.dnd awt.event awt.font awt.geom awt.im
  awt.image awt.image.renderable awt.im.spi awt.print beans beans.beancontext io lang
  lang.annotation lang.classfile lang.classfile.attribute lang.classfile.constantpool
  lang.classfile.instruction lang.constant lang.foreign lang.instrument lang.invoke
  lang.management lang.module lang.ref lang.reflect lang.runtime math net net.http net.spi nio
  nio.channels nio.channels.spi nio.charset nio.charset.spi nio.file nio.file.attribute
  nio.file.spi rmi rmi.dgc rmi.registry rmi.server security security.cert security.interfaces
  security.spec sql text text.spi time time.chrono time.format time.temporal time.zone util
  util.concurrent util.concurrent.atomic util.concurrent.locks util.function util.jar util.logging
  util.prefs util.random util.regex util.spi util.stream util.zip
`);

/** All public classes of the packages learners name most; for the others it is not known whether a class exists. */
const CLASSES_BY_PACKAGE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "java.lang",
    names(`
      AbstractMethodError Appendable ArithmeticException ArrayIndexOutOfBoundsException
      ArrayStoreException AssertionError AutoCloseable Boolean BootstrapMethodError Byte
      CharSequence Character Class ClassCastException ClassCircularityError ClassFormatError
      ClassLoader ClassNotFoundException ClassValue CloneNotSupportedException Cloneable
      Comparable Deprecated Double Enum EnumConstantNotPresentException Error Exception
      ExceptionInInitializerError Float FunctionalInterface IO IllegalAccessError
      IllegalAccessException IllegalArgumentException IllegalCallerException
      IllegalMonitorStateException IllegalStateException IllegalThreadStateException
      IncompatibleClassChangeError IndexOutOfBoundsException InheritableThreadLocal
      InstantiationError InstantiationException Integer InternalError InterruptedException
      Iterable LayerInstantiationException LinkageError Long MatchException Math Module
      ModuleLayer NegativeArraySizeException NoClassDefFoundError NoSuchFieldError
      NoSuchFieldException NoSuchMethodError NoSuchMethodException NullPointerException Number
      NumberFormatException Object OutOfMemoryError Override Package Process ProcessBuilder
      ProcessHandle Readable Record ReflectiveOperationException Runnable Runtime
      RuntimeException RuntimePermission SafeVarargs ScopedValue SecurityException
      SecurityManager Short  StackOverflowError StackTraceElement StackWalker
      StrictMath String StringBuffer StringBuilder StringIndexOutOfBoundsException
      SuppressWarnings System Thread ThreadDeath ThreadGroup ThreadLocal Throwable
      TypeNotPresentException UnknownError UnsatisfiedLinkError UnsupportedClassVersionError
      UnsupportedOperationException VerifyError VirtualMachineError Void WrongThreadException
    `),
  ],
  [
    "java.util",
    names(`
      AbstractCollection AbstractList AbstractMap AbstractQueue AbstractSequentialList
      AbstractSet ArrayDeque ArrayList Arrays Base64 BitSet Calendar Collection Collections
      Comparator ConcurrentModificationException Currency Date Deque Dictionary
      DoubleSummaryStatistics DuplicateFormatFlagsException EmptyStackException EnumMap EnumSet
      Enumeration EventListener EventListenerProxy EventObject
      FormatFlagsConversionMismatchException Formattable FormattableFlags Formatter
      FormatterClosedException GregorianCalendar HashMap HashSet Hashtable HexFormat
      IdentityHashMap IllegalFormatCodePointException IllegalFormatConversionException
      IllegalFormatException IllegalFormatFlagsException IllegalFormatPrecisionException
      IllegalFormatWidthException IllformedLocaleException InputMismatchException
      IntSummaryStatistics InvalidPropertiesFormatException Iterator LinkedHashMap LinkedHashSet
      LinkedList List ListIterator ListResourceBundle Locale LongSummaryStatistics Map
      MissingFormatArgumentException MissingFormatWidthException MissingResourceException
      NavigableMap NavigableSet NoSuchElementException Objects Observable Observer Optional
      OptionalDouble OptionalInt OptionalLong PrimitiveIterator PriorityQueue Properties
      PropertyPermission PropertyResourceBundle Queue Random RandomAccess ResourceBundle Scanner
      SequencedCollection SequencedMap SequencedSet ServiceConfigurationError ServiceLoader Set
      SimpleTimeZone SortedMap SortedSet Spliterator Spliterators SplittableRandom Stack
      StringJoiner StringTokenizer TimeZone Timer TimerTask TooManyListenersException TreeMap
      TreeSet UUID UnknownFormatConversionException UnknownFormatFlagsException Vector
      WeakHashMap
    `),
  ],
  [
    "java.io",
    names(`
      BufferedInputStream BufferedOutputStream BufferedReader BufferedWriter
      ByteArrayInputStream ByteArrayOutputStream CharArrayReader CharArrayWriter
      CharConversionException Closeable Console DataInput DataInputStream DataOutput
      DataOutputStream EOFException Externalizable File FileDescriptor FileFilter
      FileInputStream FileNotFoundException FileOutputStream FilePermission FileReader
      FileWriter FilenameFilter FilterInputStream FilterOutputStream FilterReader FilterWriter
      Flushable IOError IOException InputStream InputStreamReader InterruptedIOException
      InvalidClassException InvalidObjectException LineNumberInputStream LineNumberReader
      NotActiveException NotSerializableException ObjectInput ObjectInputFilter
      ObjectInputStream ObjectInputValidation ObjectOutput ObjectOutputStream ObjectStreamClass
      ObjectStreamConstants ObjectStreamException ObjectStreamField OptionalDataException
      OutputStream OutputStreamWriter PipedInputStream PipedOutputStream PipedReader PipedWriter
      PrintStream PrintWriter PushbackInputStream PushbackReader RandomAccessFile Reader
      SequenceInputStream Serial Serializable SerializablePermission StreamCorruptedException
      StreamTokenizer StringBufferInputStream StringReader StringWriter SyncFailedException
      UTFDataFormatException UncheckedIOException UnsupportedEncodingException
      WriteAbortedException Writer
    `),
  ],
]);

/** Primitive types to use instead of wrapper classes that cannot be used as a type here. */
const PRIMITIVE_BY_WRAPPER: ReadonlyMap<string, string> = new Map([
  ["Float", "double"],
]);

/** Whether Java's class `className` has a public method `methodName` of its own. */
export function isJavaApiMethod(
  className: string,
  methodName: string,
  kind: keyof JavaMethodNames,
): boolean {
  return JAVA_METHODS.get(simpleNameOfJavaClass(className))?.[kind].has(methodName) ?? false;
}

/** Name of the same method in the NRW exam class `className`, if it is called differently. */
export function nrwNameForJavaMethod(className: string, methodName: string): string | null {
  return NRW_METHOD_NAMES.get(className)?.get(methodName) ?? null;
}

/** Whether Java has the package, and the class in it if `className` is not `null`. */
export function isJavaName(packageName: string, className: string | null): boolean {
  if (!JAVA_PACKAGES.has(packageName.replace(/^java\./, ""))) return false;
  return className === null || (CLASSES_BY_PACKAGE.get(packageName)?.has(className) ?? true);
}

/** `java.util.Random` becomes `Random`; other names stay as they are. */
export function simpleNameOfJavaClass(name: string): string {
  const [, packageName, className] = /^(java(?:\.[a-z]\w*)+)\.([A-Z]\w*)$/.exec(name) ?? [];
  return packageName !== undefined && className !== undefined && isJavaName(packageName, className) ? className : name;
}

/** `className` may be the simple or the full name. */
export function isJavaApiClass(className: string): boolean {
  return JAVA_CLASSES.has(simpleNameOfJavaClass(className));
}

export function primitiveTypeForWrapper(className: string): string | null {
  return PRIMITIVE_BY_WRAPPER.get(simpleNameOfJavaClass(className)) ?? null;
}

/**
 * Methods of which Java has several variants or that take any number of values, although the
 * workshop may have only one variant. It matters for method references: `String::length` says what
 * it takes, `String::toUpperCase` does not (JLS §15.13.1). Behind the name stands how many
 * parameters the variants have, `s` for `static` ones and `+` if more values may follow; `new`
 * means the constructors. Public API of Java 25; a test compares it with `java-overloads.json`.
 */
const SEVERAL_VARIANTS: Readonly<Record<string, string>> = {
  String: `
    contentEquals 1; copyValueOf s1 s3; format s1+ s2+; formatted 0+; getBytes 0 1 4; indexOf 1 2 3; join s1+
    s2; lastIndexOf 1 2; new 0 1 2 3 4; regionMatches 4 5; replace 2; split 1 2; startsWith 1 2; substring 1 2;
    toLowerCase 0 1; toUpperCase 0 1; valueOf s1 s3`,
  Character: `
    codePointAt s2 s3; codePointBefore s2 s3; codePointCount s3; digit s2; getDirectionality s1; getNumericValue
    s1; getType s1; hashCode 0 s1; isDefined s1; isDigit s1; isISOControl s1; isIdentifierIgnorable s1;
    isJavaIdentifierPart s1; isJavaIdentifierStart s1; isLetter s1; isLetterOrDigit s1; isLowerCase s1;
    isMirrored s1; isSpaceChar s1; isTitleCase s1; isUnicodeIdentifierPart s1; isUnicodeIdentifierStart s1;
    isUpperCase s1; isWhitespace s1; offsetByCodePoints s3 s5; toChars s1 s3; toLowerCase s1; toString 0 s1;
    toTitleCase s1; toUpperCase s1`,
  Byte: "hashCode 0 s1; new 1; parseByte s1 s2; toString 0 s1; valueOf s1 s2",
  Short: "hashCode 0 s1; new 1; parseShort s1 s2; toString 0 s1; valueOf s1 s2",
  Integer: `
    getInteger s1 s2; hashCode 0 s1; new 1; parseInt s1 s2 s4; parseUnsignedInt s1 s2 s4; toString 0 s1 s2;
    toUnsignedString s1 s2; valueOf s1 s2`,
  Long: `
    getLong s1 s2; hashCode 0 s1; new 1; parseLong s1 s2 s4; parseUnsignedLong s1 s2 s4; toString 0 s1 s2;
    toUnsignedString s1 s2; valueOf s1 s2`,
  Double: "hashCode 0 s1; isInfinite 0 s1; isNaN 0 s1; new 1; toString 0 s1; valueOf s1",
  Boolean: "hashCode 0 s1; new 1; toString 0 s1; valueOf s1",
  Math: `
    abs s1; absExact s1; addExact s2; ceilDiv s2; ceilDivExact s2; ceilMod s2; clamp s3; copySign s2;
    decrementExact s1; divideExact s2; floorDiv s2; floorDivExact s2; floorMod s2; fma s3; getExponent s1;
    incrementExact s1; max s2; min s2; multiplyExact s2; negateExact s1; nextAfter s2; nextDown s1; nextUp s1;
    powExact s2; round s1; scalb s2; signum s1; subtractExact s2; ulp s1; unsignedMultiplyExact s2;
    unsignedPowExact s2`,
  System: "getLogger s1 s2; getProperty s1 s2; getenv s0 s1",
  IO: "println s0 s1; readln s0 s1",
  StringBuilder: "append 1 3; indexOf 1 2; insert 2 4; lastIndexOf 1 2; new 0 1; repeat 2; substring 1 2",
  PrintStream: "append 1 3; format 1+ 2+; new 1 2 3; print 1; printf 1+ 2+; println 0 1; write 1 3",
  ArrayList: "add 1 2; addAll 1 2; listIterator 0 1; new 0 1; remove 1; toArray 0 1",
  HashMap: "new 0 1 2; remove 1 2; replace 2 3",
  Map: "of s0 s10 s12 s14 s16 s18 s2 s20 s4 s6 s8; ofEntries s0+; remove 1 2; replace 2 3",
  Entry: "comparingByKey s0 s1; comparingByValue s0 s1",
  Collection: "toArray 0 1",
  Set: "of s0 s0+ s1 s10 s2 s3 s4 s5 s6 s7 s8 s9; toArray 0 1",
  Scanner: `
    findAll 1; findInLine 1; findWithinHorizon 2; hasNext 0 1; hasNextBigInteger 0 1; hasNextByte 0 1;
    hasNextInt 0 1; hasNextLong 0 1; hasNextShort 0 1; new 1 2; next 0 1; nextBigInteger 0 1; nextByte 0 1;
    nextInt 0 1; nextLong 0 1; nextShort 0 1; skip 1; useDelimiter 1`,
};

export interface JavaVariant {
  readonly isStatic: boolean;
  readonly count: number;
  readonly isVarargs: boolean;
}

/** All variants of the method in the library class of this name; none if there is only one. */
export function javaVariants(className: string, methodName: string): readonly JavaVariant[] {
  const name = simpleNameOfJavaClass(className);
  const methods = Object.hasOwn(SEVERAL_VARIANTS, name) ? SEVERAL_VARIANTS[name]!.split(";") : [];
  const [, ...variants] = methods.map((m) => m.trim().split(/\s+/)).find(([own]) => own === methodName) ?? [];
  return variants.map((v) => ({ isStatic: v.startsWith("s"), count: Number.parseInt(v.replace("s", ""), 10), isVarargs: v.endsWith("+") }));
}
