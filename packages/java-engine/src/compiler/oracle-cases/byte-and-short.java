import java.util.*;

public class Main {
  static void o(Object x) {
    System.out.println(x + " " + (x instanceof Byte ? "Byte" : x instanceof Short ? "Short" : x instanceof Integer ? "Integer" : " ? "));
  }
  static void f(int i) { System.out.println("int"); }
  static void f(short i) { System.out.println("short"); }
  static void f(Object i) { System.out.println("obj"); }
  static void g(long i) { System.out.println("long"); }
  static void g(Byte i) { System.out.println("Byte"); }
  public static void main(String[] a) {
    byte b = 127;
    b++;
    System.out.println(b);
    b += 200;
    System.out.println(b);
    short s = (short)40000;
    System.out.println(s);
    o((byte)300);
    o((short)1);
    boolean k = true;
    o(k ? b : s);
    o(k ? b : 1);
    o(k ? b : 1000);
    o(k ? b : 'a');
    o(k ? s : 'a');
    o(k ? (Byte)b : 1);
    o(k ? (Byte)b : (Short)s);
    o(k ? 'a' : b);
    final byte cb = 5;
    o(k ? 'a' : cb);
    o(k ? cb : 'a');
    o(b + b);
    o(-b);
    o(+b);
    o(~b);
    Byte x = 5, y = 5;
    Short p = 200, q = 200;
    System.out.println((x == y) + " " + (p == q) + " " + p.equals(q) + " " + p.equals(200) + " " + x.compareTo((byte)9) + " " + Byte.compare((byte)5, (byte)100) + " " + Short.compare((short)-3, (short)3) + " " + x.hashCode() + p.hashCode());
    try { Byte.parseByte("300"); } catch (RuntimeException e) { System.out.println(e); }
    try { Byte.parseByte("abc"); } catch (RuntimeException e) { System.out.println(e); }
    try { Short.parseShort("99999"); } catch (RuntimeException e) { System.out.println(e); }
    try { Short.parseShort(null); } catch (RuntimeException e) { System.out.println(e); }
    try { Byte.valueOf(""); } catch (RuntimeException e) { System.out.println(e); }
    try { Byte.parseByte("99999999999"); } catch (RuntimeException e) { System.out.println(e); }
    System.out.println(Byte.valueOf("-7") + Byte.MAX_VALUE + Byte.MIN_VALUE + Short.MAX_VALUE + Short.MIN_VALUE + " " + Byte.toString((byte)3) + Short.toString((short)4));
    f(b);
    f('a');
    f(s);
    g(b);
    g(x);
    System.out.println(String.format("%d %x %o %X %s %5d|", (byte)-1, (byte)-1, (byte)-1, (short)-2, (byte)4, s));
    try { String.format("%c", (byte)65); } catch (RuntimeException e) { System.out.println(e); }
    System.out.println(String.format("%c", (byte)65));
    try {
      Byte n = null;
      byte m = n;
    } catch (RuntimeException e) { System.out.println(e); }
    try {
      byte[] n = null;
      n[0] = 1;
    } catch (RuntimeException e) { System.out.println(e); }
    try {
      short[] n = null;
      int z = n[0];
    } catch (RuntimeException e) { System.out.println(e); }
    try {
      Object n = 1;
      Byte m = (Byte)n;
    } catch (RuntimeException e) { System.out.println(e); }
    try {
      Object n = (byte)1;
      int m = (int)n;
    } catch (RuntimeException e) { System.out.println(e); }
    byte[] ar = { 1, 2, (byte)200 };
    ar[0] += 130;
    ar[1]--;
    for(byte e : ar) System.out.print(e + " ");
    for(int e : ar) System.out.print(e + " ");
    Object oo = ar;
    System.out.println((oo instanceof byte[]) + " " + (oo instanceof int[]) + " " + (oo instanceof short[]));
    b = (byte)0xFF;
    System.out.println((b & 0xFF) + " " + (b >>> 4) + " " + (b >> 1) + " " + (byte)(b << 1));
    b >>>= 1;
    System.out.println(b);
    switch(b) {
      case 127: System.out.println("x");
      break;
      case -1: System.out.println("m1");
    }
    Byte w = 3;
    switch(w) {
      case 3 -> System.out.println("drei");
      default -> { }
    }
    w++;
    o(w);
    w = (byte)(w + 1);
    o(w);
    System.out.println((byte)3.99e9 + " " + (short)1e10 + " " + (byte)-3.7 + " " + (byte)70000L + " " + (char)(byte)-1 + 0 + " " + (int)(char)(byte)-1 + " " + (short)'\uffff');
    System.out.println(Double.valueOf(300.7).byteValue() + " " + Integer.valueOf(70000).shortValue() + " " + Long.valueOf(1L << 33).byteValue());
    double dd = b;
    long ll = s;
    System.out.println(dd + " " + ll + " " + (b + 1.5) + (b + 1L));
    HashMap<Byte, Short> hm = new HashMap<>();
    hm.put((byte)1, (short)2);
    System.out.println(hm.get((byte)1) + " " + hm.get(1));
    Number nn = b;
    System.out.println(nn.intValue() + " " + nn.byteValue() + " " + nn.shortValue());
    StringBuilder sb = new StringBuilder();
    sb.append(b).append(s);
    System.out.println(sb);
    System.out.println(Math.abs(b) + " " + Math.max(b, s) + " " + String.valueOf(b));
    char ch = 'a';
    ch += b;
    System.out.println(ch);
    final int ci = 10;
    byte bb = ci;
    Byte cc = ci;
    System.out.println(bb + cc);
    byte[] z = new byte[3];
    System.out.println(z[1]);
    long sum = 0;
    for(byte i = 0;i >= 0;i++) sum += i;
    System.out.println(sum);
  }
}
