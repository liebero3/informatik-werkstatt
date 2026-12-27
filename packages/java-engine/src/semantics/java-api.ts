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

/** `java.util.Random` becomes `Random`; other names stay as they are. */
export function simpleNameOfJavaClass(name: string): string {
  return /^java(?:\.[a-z]\w*)+\.([A-Z]\w*)$/.exec(name)?.[1] ?? name;
}

/** `className` may be the simple or the full name. */
export function isJavaApiClass(className: string): boolean {
  return JAVA_CLASSES.has(simpleNameOfJavaClass(className));
}

export function primitiveTypeForWrapper(className: string): string | null {
  return PRIMITIVE_BY_WRAPPER.get(simpleNameOfJavaClass(className)) ?? null;
}

/**
 * Methods of which Java has several variants, although the workshop may have only one. It matters
 * for method references: `String::length` says what it takes, `String::toUpperCase` does not
 * (JLS §15.13.1). Public API of Java 25, without variants inherited from `Object`.
 */
const OVERLOADED_METHODS: Readonly<Record<string, readonly string[]>> = {
  String: ["format", "indexOf", "join", "lastIndexOf", "replace", "split", "startsWith", "substring", "toLowerCase", "toUpperCase", "valueOf"],
  Byte: ["hashCode", "parseByte", "toString", "valueOf"],
  Short: ["hashCode", "parseShort", "toString", "valueOf"],
  Integer: ["hashCode", "parseInt", "toString", "valueOf"],
  Long: ["hashCode", "parseLong", "toString", "valueOf"],
  Double: ["hashCode", "isInfinite", "isNaN", "toString", "valueOf"],
  Character: [
    "getNumericValue", "hashCode", "isDigit", "isLetter", "isLetterOrDigit", "isLowerCase", "isUpperCase", "isWhitespace",
    "toLowerCase", "toString", "toUpperCase",
  ],
  Boolean: ["hashCode", "toString", "valueOf"],
  Math: ["abs", "floorDiv", "floorMod", "max", "min", "round", "signum"],
  IO: ["println"],
  ArrayList: ["add", "remove", "toArray"],
  HashMap: ["remove", "replace"],
  Map: ["remove", "replace"],
  StringBuilder: ["append", "indexOf", "insert", "lastIndexOf"],
  Scanner: ["hasNext", "hasNextInt", "next", "nextInt"],
};

/** Whether the library class of this name has several methods `methodName` in Java. */
export function isJavaOverloaded(className: string, methodName: string): boolean {
  return Object.hasOwn(OVERLOADED_METHODS, className) && OVERLOADED_METHODS[className]!.includes(methodName);
}
