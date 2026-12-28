public class Main {
  public static void main(String[] args) {
    System.out.println(Integer.parseInt("-12") + Integer.valueOf("7") + Integer.valueOf(8));
    System.out.println(Long.parseLong("9999999999") + Long.valueOf("1") + Long.valueOf(2L));
    System.out.println(Double.parseDouble("1.5e3") + Double.valueOf("2") + Double.valueOf(3));
    System.out.println(Boolean.parseBoolean("TRUE") + " " + Boolean.valueOf("x") + Boolean.valueOf(true));
    System.out.println(Character.valueOf('x') + Character.toString('y') + Character.compare('a', 'c'));
    System.out.println(Integer.compare(3, 5) + " " + Long.compare(5L, 3) + Double.compare(1.0, 1.0) + Boolean.compare(true, false));
    System.out.println(Integer.toString(5) + Long.toString(6L) + Double.toString(1.0) + Boolean.toString(false));
    System.out.println(Integer.MAX_VALUE + " " + Long.MIN_VALUE + " " + Double.MAX_VALUE + Integer.MIN_VALUE + Long.MAX_VALUE);
    System.out.println(Integer.max(3, 4) + Integer.min(1, 2) + Long.max(5L, 6) + Double.min(1.5, 2) + " " + Double.max(3, 4));
    try { Integer.parseInt("x1"); } catch (NumberFormatException e) { System.out.println(e.getMessage()); }
    try { Long.valueOf(""); } catch (NumberFormatException e) { System.out.println(e.getMessage()); }
    try { Double.parseDouble("abc"); } catch (NumberFormatException e) { System.out.println(e.getMessage()); }
    try { Double.valueOf(" "); } catch (NumberFormatException e) { System.out.println(e.getMessage()); }
    try { Integer.parseInt("99999999999"); } catch (NumberFormatException e) {
      System.out.println(e.getMessage());
    }
    Double d = 2.7;
    System.out.println(d.intValue() + " " + d.longValue() + d.doubleValue() + d.isNaN() + d.isInfinite() + d.compareTo(3.0) + d.hashCode() + d.toString() + d.equals(2.7));
    Boolean b = false;
    System.out.println(b.booleanValue() + "" + b.compareTo(true) + b.hashCode() + b.toString().length());
    Character c = 'k';
    System.out.println(c.charValue() + "" + c.compareTo('a') + c.hashCode() + c.toString() + c.equals('k'));
    Long l = 1L << 40;
    System.out.println(l.intValue() + " " + l.hashCode() + l.compareTo(5L) + l.doubleValue());
    Integer i = 65;
    System.out.println(i.longValue() + i.doubleValue() + i.toString() + i.hashCode());
    System.out.println(String.format("%d %.2f %c %b %s %5d", i, d, c, b, l, l));
    System.out.printf("%s %x%n", d, i);
    System.out.println("abc".compareTo("abd") + "" + String.valueOf(d) + String.valueOf(c) + String.valueOf((Object) i));
    StringBuilder sb = new StringBuilder();
    sb.append(i).append(d).append(c).append(b).append(l);
    System.out.println(sb);
    System.out.println(Math.max(i, 7) + Math.abs(d) + Math.pow(i, 2) + Math.max(i, d) + Math.round(d));
  }
}
