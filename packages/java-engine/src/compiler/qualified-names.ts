/**
 * Class names as Java shows them at run time, e.g. `java.io.IOException` or `Main$Node`.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri } from "../contracts/index.js";
import { displayThrowableName, qualifiedThrowableName } from "../semantics/java-throwables.js";
import type { ClassSymbol, JavaType, SemanticModel } from "../semantics/index.js";
import { SyntaxKind, TokenKind, type SyntaxNode } from "../syntax/index.js";
import { ArrayElementCode, HeapRecordKind, type HeapRecord } from "../vm/index.js";

/** What `getClass().getName()` gives in Java for the objects of a program. */
export interface RuntimeClassNames {
  /** By class id, e.g. `java.io.IOException` or `Main$Node`. */
  readonly classes: readonly string[];
  /** For arrays of objects by their element code, from `ArrayElementCode.FIRST_OTHER` on. */
  readonly arrays: readonly string[];
}

const TYPE_DECLARATIONS: readonly SyntaxKind[] = [
  SyntaxKind.ClassDecl,
  SyntaxKind.InterfaceDecl,
  SyntaxKind.RecordDecl,
  SyntaxKind.EnumDecl,
];

/** Packages of the other library classes; those of the NRW exams have none. */
const PACKAGES: Readonly<Record<string, string>> = {
  ArrayList: "java.util",
  HashMap: "java.util",
  Scanner: "java.util",
  InputStream: "java.io",
  Integer: "java.lang",
  Object: "java.lang",
  String: "java.lang",
  StringBuilder: "java.lang",
};

function fileBaseName(uri: FileUri): string {
  const name = uri.slice(uri.lastIndexOf("/") + 1);
  return name.endsWith(".java") ? name.slice(0, -".java".length) : name;
}

function packageOf(root: SyntaxNode): string {
  const declaration = root.children().find((c) => c.kind === SyntaxKind.PackageDecl);
  const name = declaration?.children().find((c) => c.kind === SyntaxKind.QualifiedName) ?? declaration;
  const parts = name?.tokens().filter((t) => t.kind === TokenKind.Identifier) ?? [];
  return parts.map((t) => `${t.text}.`).join("");
}

/** Names of all classes of the program by their simple name. */
export function qualifiedClassNames(model: SemanticModel): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const symbolAt = new Map<string, ClassSymbol>();
  for (const cls of model.classes.values()) {
    symbolAt.set(model.nodeKey(cls.uri, cls.nodeId), cls);
    names.set(cls.name, cls.isCompactImplicit ? fileBaseName(cls.uri) : displayThrowableName(cls.name));
  }

  const visit = (uri: FileUri, node: SyntaxNode, prefix: string): void => {
    for (const child of node.children()) {
      const cls = TYPE_DECLARATIONS.includes(child.kind) ? symbolAt.get(model.nodeKey(uri, child.id)) : undefined;
      if (cls === undefined) {
        visit(uri, child, prefix);
      } else {
        names.set(cls.name, prefix + cls.name);
        visit(uri, child, `${prefix}${cls.name}$`);
      }
    }
  };
  for (const { uri, parseResult } of model.files) {
    if (uri.startsWith("stdlib:")) continue;
    const isCompact = [...model.classes.values()].some((c) => c.isCompactImplicit && c.uri === uri);
    // Classes next to a `main` without a class around it are nested in the class of the file.
    visit(uri, parseResult.root, isCompact ? `${fileBaseName(uri)}$` : packageOf(parseResult.root));
  }

  for (const [name, packageName] of Object.entries(PACKAGES)) {
    if (model.classes.get(name)?.uri.startsWith("stdlib:") !== false) names.set(name, `${packageName}.${name}`);
  }
  for (const cls of model.classes.values()) {
    const libraryName = cls.uri.startsWith("stdlib:") ? qualifiedThrowableName(cls.name) : null;
    if (libraryName !== null) names.set(cls.name, libraryName);
  }
  return names;
}

/**
 * A type as in the messages of Java after erasure; type parameters count as `Object`.
 * `isShort`: `Object` and `String` without their package.
 */
export function qualifiedTypeName(
  type: JavaType,
  classNames: ReadonlyMap<string, string>,
  { isShort }: { readonly isShort: boolean },
): string {
  if (type.kind === "primitive") return type.name;
  if (type.kind === "array") return `${qualifiedTypeName(type.element, classNames, { isShort })}[]`;
  const name = type.kind === "class" && classNames.has(type.name) ? type.name : "Object";
  return isShort && (name === "Object" || name === "String") ? name : classNames.get(name)!;
}

const ARRAY_CODES: Readonly<Record<string, string>> = { int: "I", long: "J", double: "D", char: "C", boolean: "Z" };

/** Name of the class of an object of this type, e.g. `[I` for `int[]` (`Class.getName()`). */
export function runtimeClassName(type: JavaType, classNames: ReadonlyMap<string, string>): string {
  if (type.kind !== "array") return qualifiedTypeName(type, classNames, { isShort: false });
  const { element } = type;
  if (element.kind === "array") return `[${runtimeClassName(element, classNames)}`;
  if (element.kind === "primitive") return `[${ARRAY_CODES[element.name]}`;
  return `[L${qualifiedTypeName(element, classNames, { isShort: false })};`;
}

/** Class name of an object or array of the running program; the only source for all texts that name it. */
export function runtimeClassNameOf(rec: HeapRecord, names: RuntimeClassNames): string {
  switch (rec.kind) {
    case HeapRecordKind.OBJECT:
      return names.classes[rec.classId]!;
    case HeapRecordKind.DOUBLE_ARRAY:
      return "[D";
    case HeapRecordKind.LONG_ARRAY:
      return "[J";
    case HeapRecordKind.INT_ARRAY:
      return rec.elementCode === ArrayElementCode.CHAR ? "[C" : rec.elementCode === ArrayElementCode.BOOLEAN ? "[Z" : "[I";
    case HeapRecordKind.REF_ARRAY:
      return names.arrays[rec.elementCode - ArrayElementCode.FIRST_OTHER] ?? "[Ljava.lang.String;";
  }
}
