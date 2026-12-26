/**
 * Names from the public Java API documentation (`@oide/java-engine/semantics`).
 *
 * The workshop implements only part of the Java library. With these names the analyzer can
 * tell a method that exists in Java but not here from a misspelled one.
 */

const names = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/));

/** Public methods per class, inherited `Object` methods listed only under `Object`. */
const JAVA_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "Object",
    names(`
      equals getClass hashCode notify notifyAll toString wait
    `),
  ],
  [
    "String",
    names(`
      charAt chars codePointAt codePointBefore codePointCount codePoints compareTo
      compareToIgnoreCase concat contains contentEquals copyValueOf describeConstable
      endsWith equals equalsIgnoreCase format formatted getBytes getChars hashCode indent
      indexOf intern isBlank isEmpty join lastIndexOf length lines matches
      offsetByCodePoints regionMatches repeat replace replaceAll replaceFirst
      resolveConstantDesc split splitWithDelimiters startsWith strip stripIndent
      stripLeading stripTrailing subSequence substring toCharArray toLowerCase toString
      toUpperCase transform translateEscapes trim valueOf
    `),
  ],
  [
    "Character",
    names(`
      charCount charValue codePointAt codePointBefore codePointCount codePointOf compare
      compareTo describeConstable digit equals forDigit getDirectionality getName
      getNumericValue getType hashCode highSurrogate isAlphabetic isBmpCodePoint isDefined
      isDigit isEmoji isEmojiComponent isEmojiModifier isEmojiModifierBase
      isEmojiPresentation isExtendedPictographic isHighSurrogate isISOControl
      isIdentifierIgnorable isIdeographic isJavaIdentifierPart isJavaIdentifierStart
      isJavaLetter isJavaLetterOrDigit isLetter isLetterOrDigit isLowSurrogate isLowerCase
      isMirrored isSpace isSpaceChar isSupplementaryCodePoint isSurrogate isSurrogatePair
      isTitleCase isUnicodeIdentifierPart isUnicodeIdentifierStart isUpperCase
      isValidCodePoint isWhitespace lowSurrogate offsetByCodePoints reverseBytes toChars
      toCodePoint toLowerCase toString toTitleCase toUpperCase valueOf
    `),
  ],
  [
    "Integer",
    names(`
      bitCount byteValue compare compareTo compareUnsigned compress decode
      describeConstable divideUnsigned doubleValue equals expand floatValue getInteger
      hashCode highestOneBit intValue longValue lowestOneBit max min numberOfLeadingZeros
      numberOfTrailingZeros parseInt parseUnsignedInt remainderUnsigned
      resolveConstantDesc reverse reverseBytes rotateLeft rotateRight shortValue signum
      sum toBinaryString toHexString toOctalString toString toUnsignedLong
      toUnsignedString valueOf
    `),
  ],
  [
    "Long",
    names(`
      bitCount byteValue compare compareTo compareUnsigned compress decode
      describeConstable divideUnsigned doubleValue equals expand floatValue getLong
      hashCode highestOneBit intValue longValue lowestOneBit max min numberOfLeadingZeros
      numberOfTrailingZeros parseLong parseUnsignedLong remainderUnsigned
      resolveConstantDesc reverse reverseBytes rotateLeft rotateRight shortValue signum
      sum toBinaryString toHexString toOctalString toString toUnsignedString valueOf
    `),
  ],
  [
    "Double",
    names(`
      byteValue compare compareTo describeConstable doubleToLongBits doubleToRawLongBits
      doubleValue equals floatValue hashCode intValue isFinite isInfinite isNaN
      longBitsToDouble longValue max min parseDouble resolveConstantDesc shortValue sum
      toHexString toString valueOf
    `),
  ],
  [
    "Math",
    names(`
      IEEEremainder abs absExact acos addExact asin atan atan2 cbrt ceil ceilDiv
      ceilDivExact ceilMod clamp copySign cos cosh decrementExact divideExact exp expm1
      floor floorDiv floorDivExact floorMod fma getExponent hypot incrementExact log log10
      log1p max min multiplyExact multiplyFull multiplyHigh negateExact nextAfter nextDown
      nextUp pow powExact random rint round scalb signum sin sinh sqrt subtractExact tan
      tanh toDegrees toIntExact toRadians ulp unsignedMultiplyExact unsignedMultiplyHigh
      unsignedPowExact
    `),
  ],
  [
    "System",
    names(`
      arraycopy clearProperty console currentTimeMillis exit gc getLogger getProperties
      getProperty getSecurityManager getenv identityHashCode inheritedChannel
      lineSeparator load loadLibrary mapLibraryName nanoTime runFinalization setErr setIn
      setOut setProperties setProperty setSecurityManager
    `),
  ],
  [
    "PrintStream",
    names(`
      append charset checkError close flush format nullOutputStream print printf println
      write writeBytes
    `),
  ],
  [
    "ArrayList",
    names(`
      add addAll addFirst addLast clear clone contains containsAll ensureCapacity equals
      forEach get getFirst getLast hashCode indexOf isEmpty iterator lastIndexOf
      listIterator parallelStream remove removeAll removeFirst removeIf removeLast
      replaceAll retainAll reversed set size sort spliterator stream subList toArray
      toString trimToSize
    `),
  ],
  [
    "HashMap",
    names(`
      clear clone compute computeIfAbsent computeIfPresent containsKey containsValue
      entrySet equals forEach get getOrDefault hashCode isEmpty keySet merge newHashMap
      put putAll putIfAbsent remove replace replaceAll size toString values
    `),
  ],
  [
    "StringBuilder",
    names(`
      append appendCodePoint compareTo delete deleteCharAt indexOf insert isEmpty
      lastIndexOf repeat replace reverse toString
    `),
  ],
  [
    "Stack",
    names(`
      add addAll addElement addFirst addLast capacity clear clone contains containsAll copyInto
      elementAt elements empty ensureCapacity firstElement forEach get getFirst getLast indexOf
      insertElementAt isEmpty iterator lastElement lastIndexOf listIterator parallelStream peek
      pop push remove removeAll removeAllElements removeElement removeElementAt removeFirst
      removeIf removeLast replaceAll retainAll reversed search set setElementAt setSize size
      sort spliterator stream subList toArray trimToSize
    `),
  ],
  [
    "Queue",
    names(`
      add addAll clear contains containsAll element forEach isEmpty iterator offer
      parallelStream peek poll remove removeAll removeIf retainAll size spliterator stream
      toArray
    `),
  ],
  [
    "List",
    names(`
      add addAll addFirst addLast clear contains containsAll copyOf forEach get getFirst
      getLast indexOf isEmpty iterator lastIndexOf listIterator of parallelStream remove
      removeAll removeFirst removeIf removeLast replaceAll retainAll reversed set size sort
      spliterator stream subList toArray
    `),
  ],
  [
    "Scanner",
    names(`
      close delimiter findAll findInLine findWithinHorizon forEachRemaining hasNext
      hasNextBigDecimal hasNextBigInteger hasNextBoolean hasNextByte hasNextDouble
      hasNextFloat hasNextInt hasNextLine hasNextLong hasNextShort ioException locale
      match next nextBigDecimal nextBigInteger nextBoolean nextByte nextDouble nextFloat
      nextInt nextLine nextLong nextShort radix remove reset skip toString tokens
      useDelimiter useLocale useRadix
    `),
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
  AbstractList AbstractMap ArrayDeque ArrayList Arrays AtomicInteger AtomicLong BigDecimal
  BigInteger Boolean BufferedReader BufferedWriter Byte CharSequence Character Class
  Collection Collections Collectors Comparable Comparator Date DateTimeFormatter
  DecimalFormat Deque Double Duration EnumMap File FileReader FileWriter Files Float
  HashMap HashSet Hashtable InputStreamReader Instant IntStream Integer Iterable Iterator
  LinkedHashMap LinkedHashSet LinkedList List ListIterator LocalDate LocalDateTime LocalTime
  Locale Long Map Matcher Math NumberFormat Number Objects Optional Path Paths Pattern
  PrintStream PrintWriter PriorityQueue Queue Random Runnable Runtime Scanner Set Short
  SimpleDateFormat Stack Stream StringBuffer StringBuilder StringJoiner Thread ThreadLocalRandom
  TimeUnit Timer TimerTask TreeMap TreeSet UUID Vector
`);

/** Primitive types to use instead of wrapper classes that cannot be used as a type here. */
const PRIMITIVE_BY_WRAPPER: ReadonlyMap<string, string> = new Map([
  ["Boolean", "boolean"],
  ["Byte", "int"],
  ["Character", "char"],
  ["Float", "double"],
  ["Short", "int"],
]);

/** Whether Java's class `className` has a public method `methodName` of its own. */
export function isJavaApiMethod(className: string, methodName: string): boolean {
  return JAVA_METHODS.get(className)?.has(methodName) ?? false;
}

/** Name of the same method in the NRW exam class `className`, if it is called differently. */
export function nrwNameForJavaMethod(className: string, methodName: string): string | null {
  return NRW_METHOD_NAMES.get(className)?.get(methodName) ?? null;
}

/** `java.util.Random` becomes `Random`; other names stay as they are. */
export function simpleNameOfJavaClass(name: string): string {
  return /^java(?:\.[a-z]\w*)+\.([A-Z]\w*)$/.exec(name)?.[1] ?? name;
}

export function isJavaApiClass(className: string): boolean {
  return JAVA_CLASSES.has(className);
}

export function primitiveTypeForWrapper(className: string): string | null {
  return PRIMITIVE_BY_WRAPPER.get(className) ?? null;
}
