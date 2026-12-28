/**
 * `String.format` / `System.out.printf` (`@oide/java-engine/compiler`).
 *
 * Written from the public `java.util.Formatter` API documentation. Numbers always use the
 * decimal point, like `System.out.println`, so results do not depend on the device language.
 */

export type JavaFormatErrorKind =
  | "DuplicateFormatFlagsException"
  | "FormatFlagsConversionMismatchException"
  | "IllegalFormatArgumentIndexException"
  | "IllegalFormatCodePointException"
  | "IllegalFormatConversionException"
  | "IllegalFormatFlagsException"
  | "IllegalFormatPrecisionException"
  | "IllegalFormatWidthException"
  | "MissingFormatArgumentException"
  | "MissingFormatWidthException"
  | "OutOfMemoryError"
  | "UnknownFormatConversionException"
  | "UnsupportedOperationException";

export class JavaFormatError extends Error {
  readonly kind: JavaFormatErrorKind;
  /** What `getMessage()` gives in Java. */
  readonly javaMessage: string | undefined;

  constructor(kind: JavaFormatErrorKind, message: string, javaMessage?: string) {
    super(message);
    this.name = "JavaFormatError";
    this.kind = kind;
    this.javaMessage = javaMessage;
  }
}

export type JavaFormatArg =
  | { readonly type: "byte" | "short" | "int"; readonly value: number }
  | { readonly type: "long"; readonly value: bigint }
  | { readonly type: "double"; readonly value: number; readonly text: string }
  | { readonly type: "char"; readonly value: number }
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "null" }
  /** Strings and all other objects, already converted with `toString()`. */
  | {
      readonly type: "object";
      readonly className: string;
      /** What `getClass().getName()` gives in Java. */
      readonly javaClassName: string;
      readonly text: string;
    };

interface FormatSpecifier {
  /** The placeholder as written, e.g. `%-8.2f`. */
  readonly source: string;
  /** 1-based explicit argument index (`%2$s`), or `null`. */
  readonly argIndex: number | null;
  /** `%<s`: use the argument of the previous placeholder again. */
  readonly reusesPrevious: boolean;
  readonly flags: ReadonlySet<string>;
  readonly width: number | null;
  readonly precision: number | null;
  readonly conversion: string;
  /** `%S`, `%X`, ...: result in capital letters. */
  readonly isUpper: boolean;
}

const FLAG_CHARS = "-#+ 0,(";
const MAX_INT = 0x7fffffff;

const quote = (text: string): string => `"${text}"`;

// ---------------------------------------------------------------------------
// Parsing and checking of placeholders
// ---------------------------------------------------------------------------

class FormatParser {
  private readonly format: string;
  private pos = 0;

  constructor(format: string) {
    this.format = format;
  }

  parse(): (string | FormatSpecifier)[] {
    const parts: (string | FormatSpecifier)[] = [];
    while (this.pos < this.format.length) {
      const percent = this.format.indexOf("%", this.pos);
      if (percent < 0) {
        parts.push(this.format.slice(this.pos));
        break;
      }
      if (percent > this.pos) parts.push(this.format.slice(this.pos, percent));
      this.pos = percent + 1;
      parts.push(this.parseSpecifier(percent));
    }
    return parts;
  }

  private readDigits(): string {
    const start = this.pos;
    while (/^\d$/.test(this.format[this.pos] ?? "")) this.pos += 1;
    return this.format.slice(start, this.pos);
  }

  private parseSpecifier(start: number): FormatSpecifier {
    // Leading digits are either the argument index (`2$`) or flags and width.
    const index = this.readDigits();
    let argIndex: number | null = null;
    if (index !== "" && this.format[this.pos] === "$") {
      this.pos += 1;
      argIndex = Number(index);
    } else {
      this.pos = start + 1;
    }

    const flagStart = this.pos;
    while (this.pos < this.format.length && `${FLAG_CHARS}<`.includes(this.format[this.pos]!)) {
      this.pos += 1;
    }
    const flagText = this.format.slice(flagStart, this.pos);

    const width = this.readDigits();
    let precision: string | null = null;
    if (this.format[this.pos] === ".") {
      this.pos += 1;
      precision = this.readDigits();
    }
    const conversion = this.format[this.pos] ?? "";
    if (precision === "" || !/^[a-zA-Z%]$/.test(conversion)) {
      throw this.unknownConversion(this.format[start + 1] ?? "%");
    }
    this.pos += 1;
    const source = this.format.slice(start, this.pos);

    if (argIndex !== null && (argIndex === 0 || argIndex > MAX_INT)) {
      throw new JavaFormatError(
        "IllegalFormatArgumentIndexException",
        `Im Platzhalter ${quote(source)} ist die Nummer des Werts ungültig. Gezählt wird ab 1.`,
        argIndex === 0
          ? "Illegal format argument index = 0"
          : "Format argument index: (not representable as int)",
      );
    }
    const flags = new Set(flagText.replaceAll("<", ""));
    if (flags.size + (flagText.includes("<") ? 1 : 0) !== flagText.length) {
      throw new JavaFormatError(
        "DuplicateFormatFlagsException",
        `Im Platzhalter ${quote(source)} steht ein Zeichen doppelt.`,
        `Flags = '${[...flagText].find((flag, i) => flagText.indexOf(flag) !== i)}'`,
      );
    }
    if (/^[tT]$/.test(conversion) && /^[a-zA-Z]$/.test(this.format[this.pos] ?? "")) {
      throw unsupportedConversion(source, "Datum und Uhrzeit");
    }
    if (!/^[bBhHsScCdoxXeEfgGaAn%]$/.test(conversion)) {
      throw this.unknownConversion(conversion);
    }
    if (/^[hHaA]$/.test(conversion)) {
      throw unsupportedConversion(source, "diese Schreibweise");
    }

    const specifier: FormatSpecifier = {
      source,
      argIndex,
      reusesPrevious: flagText.includes("<"),
      flags,
      width: width === "" ? null : Number(width),
      precision: precision === null ? null : Number(precision),
      conversion: conversion.toLowerCase(),
      isUpper: conversion !== conversion.toLowerCase(),
    };
    checkSpecifier(specifier);
    return specifier;
  }

  private unknownConversion(conversion: string): JavaFormatError {
    const hint =
      conversion === "%"
        ? "Für ein Prozentzeichen im Text schreibe %%."
        : "Üblich sind %d (ganze Zahl), %f (Kommazahl), %s (Text), %c (Zeichen), %b (Wahrheitswert) und %n (neue Zeile).";
    return new JavaFormatError(
      "UnknownFormatConversionException",
      `Unbekannter Platzhalter in ${quote(this.format)} bei '${conversion}'. ${hint}`,
      `Conversion = '${conversion}'`,
    );
  }
}

function unsupportedConversion(source: string, what: string): JavaFormatError {
  return new JavaFormatError(
    "UnsupportedOperationException",
    `Die Werkstatt unterstützt ${what} beim Formatieren nicht (Platzhalter ${quote(source)}).`,
  );
}

function checkSpecifier(spec: FormatSpecifier): void {
  const { source, flags, width, precision, conversion } = spec;
  if (width !== null && width > MAX_INT) throw illegalWidth(source, width);
  if (precision !== null && precision > MAX_INT) throw illegalPrecision(source, precision);

  const hasFlag = (candidates: string): string | undefined =>
    [...candidates].find((flag) => flags.has(flag));

  if (conversion === "n") {
    if (precision !== null) throw illegalPrecision(source, precision);
    if (width !== null) throw illegalWidth(source, width);
    if (flags.size > 0 || spec.reusesPrevious) throw illegalFlags(spec);
    return;
  }
  if (conversion === "%") {
    if (precision !== null) throw illegalPrecision(source, precision);
    if (hasFlag("#+ 0,(") !== undefined || spec.reusesPrevious) throw illegalFlags(spec);
    if (flags.has("-") && width === null) throw missingWidth(source);
    return;
  }

  const isIntegral = conversion === "d" || conversion === "o" || conversion === "x";
  const forbiddenFlags: Readonly<Record<string, string>> = {
    b: "#+ 0,(",
    s: "+ 0,(",
    c: "#+ 0,(",
    d: "#",
    o: ",",
    x: ",",
    e: ",",
    g: "#",
    f: "",
  };
  const isNumeric = isIntegral || conversion === "e" || conversion === "f" || conversion === "g";
  const forbidden = hasFlag(forbiddenFlags[conversion]!);
  if (isNumeric) {
    if (hasFlag("-0") !== undefined && width === null) throw missingWidth(source);
    if ((flags.has("+") && flags.has(" ")) || (flags.has("-") && flags.has("0"))) {
      throw illegalFlags(spec);
    }
    if (precision !== null && isIntegral) throw illegalPrecision(source, precision);
    if (forbidden !== undefined) throw flagMismatch(source, forbidden, conversion);
    return;
  }
  if (precision !== null && conversion === "c") throw illegalPrecision(source, precision);
  const lacksWidth = flags.has("-") && width === null;
  if (lacksWidth && conversion !== "c" && forbidden !== "#") throw missingWidth(source);
  if (forbidden !== undefined) throw flagMismatch(source, forbidden, conversion);
  if (lacksWidth) throw missingWidth(source);
}

/** Java names a number that does not fit into an `int` by the smallest `int`. */
function numberText(value: number): string {
  return String(value > MAX_INT ? -MAX_INT - 1 : value);
}

function illegalWidth(source: string, width: number): JavaFormatError {
  return new JavaFormatError(
    "IllegalFormatWidthException",
    `Im Platzhalter ${quote(source)} ist die Breite nicht erlaubt.`,
    numberText(width),
  );
}

function illegalPrecision(source: string, precision: number): JavaFormatError {
  return new JavaFormatError(
    "IllegalFormatPrecisionException",
    `Im Platzhalter ${quote(source)} ist die Angabe nach dem Punkt nicht erlaubt.`,
    numberText(precision),
  );
}

function illegalFlags({ source, flags }: FormatSpecifier): JavaFormatError {
  return new JavaFormatError(
    "IllegalFormatFlagsException",
    `Im Platzhalter ${quote(source)} passen die Zeichen nach dem % nicht zusammen.`,
    `Flags = '${[..."-#+ 0,("].filter((flag) => flags.has(flag)).join("")}'`,
  );
}

function missingWidth(source: string): JavaFormatError {
  return new JavaFormatError(
    "MissingFormatWidthException",
    `Im Platzhalter ${quote(source)} fehlt die Breite, zum Beispiel %-8d oder %08d.`,
    source,
  );
}

function flagMismatch(source: string, flag: string, conversion: string): JavaFormatError {
  return new JavaFormatError(
    "FormatFlagsConversionMismatchException",
    `Im Platzhalter ${quote(source)} passt '${flag}' nicht zu %${conversion}.`,
    `Conversion = ${conversion}, Flags = ${flag}`,
  );
}

const JAVA_CLASS_NAMES: Readonly<Record<string, string>> = {
  byte: "java.lang.Byte",
  short: "java.lang.Short",
  int: "java.lang.Integer",
  long: "java.lang.Long",
  double: "java.lang.Double",
  char: "java.lang.Character",
  boolean: "java.lang.Boolean",
};

function conversionMismatch(spec: FormatSpecifier, arg: JavaFormatArg): JavaFormatError {
  const typeName = arg.type === "object" ? arg.className : arg.type;
  const placeholders: Readonly<Record<string, string>> = {
    byte: "%d",
    short: "%d",
    int: "%d",
    long: "%d",
    double: "%f (zum Beispiel %.2f)",
    char: "%c",
    boolean: "%b",
  };
  return new JavaFormatError(
    "IllegalFormatConversionException",
    `Der Platzhalter ${quote(spec.source)} passt nicht zu einem Wert vom Typ ${typeName}. Verwende dafür ${placeholders[typeName] ?? "%s"}.`,
    `${spec.conversion} != ${arg.type === "object" ? arg.javaClassName : JAVA_CLASS_NAMES[arg.type]}`,
  );
}

// ---------------------------------------------------------------------------
// Decimal digits
// ---------------------------------------------------------------------------

/** `digits` are the decimal places of `d.ddd x 10^exponent`. */
interface Decimal {
  readonly digits: string;
  readonly exponent: number;
}

/** Shortest decimal that identifies the double, with at least two digits like `Double.toString`. */
function toDecimal(value: number): Decimal {
  if (value === 0) return { digits: "0", exponent: 0 };
  let text = value.toExponential();
  if (!text.includes(".")) {
    const twoDigits = value.toExponential(1);
    if (Number(twoDigits) === value) text = twoDigits;
  }
  const [mantissa, exponent] = text.split("e") as [string, string];
  return { digits: mantissa.replace(".", ""), exponent: Number(exponent) };
}

/** Rounds half up to `count` digits (`count <= 0` keeps none); a carry raises the exponent. */
function roundDecimal(decimal: Decimal, count: number): Decimal {
  const { digits, exponent } = decimal;
  if (count >= digits.length) {
    return { digits: digits.padEnd(count, "0"), exponent };
  }
  const roundsUp = count >= 0 && digits[count]! >= "5";
  const kept = [...digits.slice(0, Math.max(0, count))];
  if (!roundsUp) {
    return { digits: kept.join(""), exponent };
  }
  let i = kept.length - 1;
  while (i >= 0 && kept[i] === "9") {
    kept[i] = "0";
    i -= 1;
  }
  if (i >= 0) {
    kept[i] = String(Number(kept[i]) + 1);
    return { digits: kept.join(""), exponent };
  }
  return { digits: `1${kept.join("")}`, exponent: exponent + 1 };
}

function toFixedNotation(decimal: Decimal, fractionDigits: number): string {
  const rounded = roundDecimal(decimal, decimal.exponent + 1 + fractionDigits);
  // All kept digits without the point; leading zeros up to the ones place.
  const scaled = rounded.digits.padStart(fractionDigits + 1, "0");
  const point = scaled.length - fractionDigits;
  const integer = scaled.slice(0, point);
  return fractionDigits === 0 ? integer : `${integer}.${scaled.slice(point)}`;
}

function toScientificNotation(decimal: Decimal, fractionDigits: number): string {
  let rounded = roundDecimal(decimal, fractionDigits + 1);
  if (rounded.digits.length > fractionDigits + 1) {
    rounded = { digits: rounded.digits.slice(0, fractionDigits + 1), exponent: rounded.exponent };
  }
  const { digits, exponent } = rounded;
  const mantissa = fractionDigits === 0 ? digits : `${digits[0]}.${digits.slice(1)}`;
  const sign = exponent < 0 ? "-" : "+";
  return `${mantissa}e${sign}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

/** `%g`: like `%f` for medium sizes, like `%e` for very small and very large numbers. */
function toGeneralNotation(decimal: Decimal, precision: number): string {
  const significant = precision === 0 ? 1 : precision;
  if (decimal.digits === "0") return toFixedNotation(decimal, significant - 1);
  const { exponent } = roundDecimal(decimal, significant);
  return exponent >= -4 && exponent < significant
    ? toFixedNotation(decimal, significant - 1 - exponent)
    : toScientificNotation(decimal, significant - 1);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function argToString(arg: JavaFormatArg): string {
  switch (arg.type) {
    case "null":
      return "null";
    case "char":
      return String.fromCharCode(arg.value);
    case "double":
    case "object":
      return arg.text;
    default:
      return String(arg.value);
  }
}

/** Adds sign, brackets, prefix, thousands separators and leading zeros around the digits. */
function decorateNumber(
  spec: FormatSpecifier,
  isNegative: boolean,
  magnitude: string,
  options: { readonly prefix?: string; readonly allowZeros?: boolean } = {},
): string {
  const { flags, width } = spec;
  const inBrackets = isNegative && flags.has("(");
  const sign = inBrackets
    ? "("
    : isNegative
      ? "-"
      : flags.has("+")
        ? "+"
        : flags.has(" ")
          ? " "
          : "";
  const head = sign + (options.prefix ?? "");
  const tail = inBrackets ? ")" : "";
  let body = magnitude;
  if (flags.has(",") && options.allowZeros !== false) {
    const integerLength = /^\d*/.exec(body)![0].length;
    const integer = body.slice(0, integerLength).replace(/\B(?=(?:\d{3})+$)/g, ",");
    body = integer + body.slice(integerLength);
  }
  if (flags.has("0") && options.allowZeros !== false && width !== null) {
    body = body.padStart(width - head.length - tail.length, "0");
  }
  return head + body + tail;
}

/** Number of bits of the integer types. */
const INTEGER_BITS: Partial<Record<JavaFormatArg["type"], number>> = { byte: 8, short: 16, int: 32, long: 64 };

function formatIntegral(spec: FormatSpecifier, arg: JavaFormatArg): string {
  const bits = INTEGER_BITS[arg.type];
  if (bits === undefined || !("value" in arg)) throw conversionMismatch(spec, arg);
  const value = BigInt(arg.value);
  if (spec.conversion === "d") {
    return decorateNumber(spec, value < 0n, String(value < 0n ? -value : value));
  }
  for (const flag of ["(", "+", " "]) {
    if (spec.flags.has(flag)) throw flagMismatch(spec.source, flag, spec.conversion);
  }
  const unsigned = BigInt.asUintN(bits, value);
  const isHex = spec.conversion === "x";
  const prefix = spec.flags.has("#") ? (isHex ? "0x" : "0") : "";
  return decorateNumber(spec, false, unsigned.toString(isHex ? 16 : 8), { prefix });
}

function formatFloat(spec: FormatSpecifier, arg: JavaFormatArg): string {
  if (arg.type !== "double") throw conversionMismatch(spec, arg);
  const { value } = arg;
  if (Number.isNaN(value)) return "NaN";
  const isNegative = value < 0 || Object.is(value, -0);
  if (!Number.isFinite(value)) {
    return decorateNumber(spec, isNegative, "Infinity", { allowZeros: false });
  }
  const decimal = toDecimal(Math.abs(value));
  const precision = spec.precision ?? 6;
  let magnitude: string;
  if (spec.conversion === "f") {
    magnitude = toFixedNotation(decimal, precision);
  } else if (spec.conversion === "e") {
    magnitude = toScientificNotation(decimal, precision);
  } else {
    magnitude = toGeneralNotation(decimal, precision);
  }
  if (spec.flags.has("#") && !magnitude.includes(".")) {
    magnitude = magnitude.replace(/^\d+/, "$&.");
  }
  return decorateNumber(spec, isNegative, magnitude);
}

function formatChar(spec: FormatSpecifier, arg: JavaFormatArg): string {
  if (arg.type === "char") return String.fromCharCode(arg.value);
  if (arg.type !== "int" && arg.type !== "byte" && arg.type !== "short") throw conversionMismatch(spec, arg);
  if (arg.value < 0 || arg.value > 0x10ffff) {
    throw new JavaFormatError(
      "IllegalFormatCodePointException",
      `Zur Zahl ${arg.value} gibt es kein Zeichen (Platzhalter ${quote(spec.source)}).`,
      `Code point = 0x${(arg.value >>> 0).toString(16)}`,
    );
  }
  return String.fromCodePoint(arg.value);
}

function formatArgument(spec: FormatSpecifier, arg: JavaFormatArg): string {
  switch (spec.conversion) {
    case "b":
    case "s": {
      if (spec.conversion === "s" && spec.flags.has("#")) {
        throw flagMismatch(spec.source, "#", "s");
      }
      const text =
        spec.conversion === "s"
          ? argToString(arg)
          : String(arg.type === "boolean" ? arg.value : arg.type !== "null");
      return spec.precision === null ? text : text.slice(0, spec.precision);
    }
    default:
      break;
  }
  if (arg.type === "null") {
    const isFloat = /^[efg]$/.test(spec.conversion);
    return isFloat && spec.precision !== null ? "null".slice(0, spec.precision) : "null";
  }
  switch (spec.conversion) {
    case "c":
      return formatChar(spec, arg);
    case "d":
    case "o":
    case "x":
      return formatIntegral(spec, arg);
    default:
      return formatFloat(spec, arg);
  }
}

/**
 * Formats like `String.format`; throws `JavaFormatError` with the Java exception name.
 * `maxLength` bounds the memory a huge width or precision may use.
 */
const NULL_ARG: JavaFormatArg = { type: "null" };

export function formatJavaString(
  format: string,
  args: readonly JavaFormatArg[] | null,
  maxLength: number,
): string {
  const parts = new FormatParser(format).parse();
  let result = "";
  let nextArg = 0;
  let previousArg = -1;
  for (const part of parts) {
    if (typeof part === "string") {
      result += part;
      continue;
    }
    if ((part.width ?? 0) > maxLength || (part.precision ?? 0) > maxLength) {
      throw new JavaFormatError(
        "OutOfMemoryError",
        `Der Platzhalter ${quote(part.source)} erzeugt einen zu langen Text.`,
      );
    }
    let text: string;
    if (part.conversion === "n") {
      text = "\n";
    } else if (part.conversion === "%") {
      text = "%";
    } else {
      if (!part.reusesPrevious) {
        previousArg = part.argIndex === null ? nextArg++ : part.argIndex - 1;
      }
      // Without an array every placeholder shows `null`, but `%<s` still needs a predecessor.
      const arg = args === null && previousArg >= 0 ? NULL_ARG : args?.[previousArg];
      if (arg === undefined) {
        throw new JavaFormatError(
          "MissingFormatArgumentException",
          `Zum Platzhalter ${quote(part.source)} fehlt der Wert. Übergib für jeden Platzhalter einen Wert.`,
          `Format specifier '${part.source}'`,
        );
      }
      text = formatArgument(part, arg);
    }
    if (part.isUpper) text = text.toUpperCase();
    const width = part.width ?? 0;
    result += part.flags.has("-") ? text.padEnd(width) : text.padStart(width);
    if (result.length > maxLength) {
      throw new JavaFormatError("OutOfMemoryError", "Der formatierte Text ist zu lang.");
    }
  }
  return result;
}
