/**
 * Java syntax the parser reads but the workshop cannot run. It is reported before anything else
 * looks at the program, so no part of a program is skipped silently.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import { SyntaxKind, TokenKind, type SyntaxNode } from "../syntax/index.js";

export interface UnsupportedSyntax {
  readonly node: SyntaxNode;
  /** Completes "Die Werkstatt unterstützt … nicht." */
  readonly feature: string;
  /** What to write instead. */
  readonly advice: string;
}

type Finding = Omit<UnsupportedSyntax, "node">;

const LOCAL_TYPE: Finding = {
  feature: "Klassen, Interfaces, Records und Enums innerhalb einer Methode",
  advice: "Schreibe die Deklaration außerhalb der Methode.",
};

const VARIABLE_ARGUMENTS: Finding = {
  feature: "Parameter mit beliebig vielen Werten (...)",
  advice: "Nimm stattdessen ein Array, zum Beispiel int[] statt int...",
};

/** The library of the workshop needs these classes of Java. An own class would take their place there, too. */
export const RESERVED_CLASS_NAMES: readonly string[] = ["String", "Object", "Integer", "Double", "Math", "System"];

function checkTypeName(declaration: SyntaxNode, reservedNames: readonly string[]): Finding | null {
  const name = declaration
    .tokens()
    .find((t) => t.kind === TokenKind.Identifier && reservedNames.includes(t.text))?.text;
  if (name === undefined) return null;
  return {
    feature: `eine eigene Klasse mit dem Namen '${name}'`,
    advice: "So heißt schon eine Klasse von Java. Gib deiner Klasse einen anderen Namen.",
  };
}

function hasToken(node: SyntaxNode, kind: TokenKind): boolean {
  return node.tokens().some((t) => t.kind === kind);
}

function hasChild(node: SyntaxNode, kind: SyntaxKind): boolean {
  return node.children().some((c) => c.kind === kind);
}

/** `parent` is the node directly around `node`. */
function checkNode(node: SyntaxNode, parent: SyntaxNode | null, reservedNames: readonly string[]): Finding | null {
  if (hasToken(node, TokenKind.UnderscoreKeyword)) {
    return { feature: "Variablen ohne Namen (_)", advice: "Gib der Variablen einen Namen, auch wenn du sie nicht brauchst." };
  }
  switch (node.kind) {
    case SyntaxKind.ThrowStmt:
      return {
        feature: "'throw'",
        advice:
          "Gib stattdessen eine Meldung aus oder liefere einen besonderen Wert zurück, zum Beispiel null oder -1.",
      };

    case SyntaxKind.ResourceList:
      return {
        feature: "'try' mit runden Klammern",
        advice: "Lege das Objekt vor dem 'try' an.",
      };

    case SyntaxKind.LambdaExpr:
      return {
        feature: "Lambda-Ausdrücke (->)",
        advice: "Schreibe stattdessen eine eigene Methode oder eine Klasse, die das Interface implementiert.",
      };

    case SyntaxKind.MethodRefExpr:
      return {
        feature: "Methodenverweise (::)",
        advice: "Rufe die Methode direkt auf, zum Beispiel in einer Schleife.",
      };

    case SyntaxKind.ClassLiteralExpr:
      return { feature: "'.class'", advice: "Prüfe die Klasse eines Objekts mit 'instanceof'." };

    case SyntaxKind.CallExpr: {
      const callee = node.children()[0]?.kind;
      if (callee !== SyntaxKind.SuperExpr && callee !== SyntaxKind.ThisExpr) return null;
      const block = parent?.kind === SyntaxKind.ExprStmt ? parent.parent : null;
      if (block?.children()[0] === parent && block?.parent?.kind === SyntaxKind.ConstructorDecl) return null;
      return {
        feature: `'${callee === SyntaxKind.SuperExpr ? "super" : "this"}(...)' an dieser Stelle`,
        advice: "Schreibe den Aufruf als erste Anweisung in den Konstruktor.",
      };
    }

    case SyntaxKind.NewExpr:
      if (!hasChild(node, SyntaxKind.ClassBody)) return null;
      return {
        feature: "Klassen ohne Namen (new ... { ... })",
        advice: "Schreibe eine eigene Klasse mit Namen und erzeuge ein Objekt davon.",
      };

    case SyntaxKind.EnumConstant:
      if (!hasChild(node, SyntaxKind.ClassBody)) return null;
      return {
        feature: "eigene Methoden für einzelne Enum-Konstanten",
        advice: "Schreibe eine Methode für das ganze Enum und unterscheide die Konstanten darin mit 'switch'.",
      };

    case SyntaxKind.MemberAccessExpr:
      if (!node.children().slice(1).some((c) => c.kind === SyntaxKind.NewExpr)) return null;
      return {
        feature: "'new' hinter einem Objekt (objekt.new Klasse())",
        advice: "Mache die innere Klasse 'static' und schreibe nur 'new Klasse()'.",
      };

    case SyntaxKind.ClassDecl:
    case SyntaxKind.RecordDecl:
    case SyntaxKind.EnumDecl:
      if (parent?.kind === SyntaxKind.Block || parent?.kind === SyntaxKind.SwitchRule) return LOCAL_TYPE;
      return checkTypeName(node, reservedNames);

    case SyntaxKind.InterfaceDecl:
      if (hasToken(node, TokenKind.At)) {
        return { feature: "eigene Annotationen (@interface)", advice: "Lass die Annotation weg." };
      }
      if (parent?.kind === SyntaxKind.Block || parent?.kind === SyntaxKind.SwitchRule) return LOCAL_TYPE;
      return checkTypeName(node, reservedNames);

    case SyntaxKind.MethodDecl:
    case SyntaxKind.ConstructorDecl:
      if (!hasChild(node, SyntaxKind.TypeParameterList)) return null;
      return {
        feature: "Methoden mit eigenem Typparameter (<T>)",
        advice: "Schreibe den Typparameter hinter den Namen der Klasse oder verwende den Typ Object.",
      };

    case SyntaxKind.TypeParameter:
      if (!hasToken(node, TokenKind.Amp)) return null;
      return {
        feature: "mehrere Schranken für einen Typparameter (&)",
        advice: "Nenne hinter 'extends' nur einen Typ.",
      };

    case SyntaxKind.RecordComponent:
      return hasToken(node, TokenKind.Ellipsis) ? VARIABLE_ARGUMENTS : null;

    case SyntaxKind.Parameter: {
      if (!hasToken(node, TokenKind.Ellipsis)) return null;
      // `main(String... args)` is a common way to write the entry method.
      const method = parent?.parent ?? null;
      const typeNode = node.children().find((c) => c.kind === SyntaxKind.TypeReference);
      const isMain =
        method?.kind === SyntaxKind.MethodDecl &&
        method.tokens().some((t) => t.text === "main") &&
        parent?.children().length === 1 &&
        ["String", "java.lang.String"].includes(typeNode?.text().replace(/\s/g, "") ?? "") &&
        !hasToken(node, TokenKind.LBracket);
      return isMain ? null : VARIABLE_ARGUMENTS;
    }

    case SyntaxKind.PrimitiveType:
      if (hasToken(node, TokenKind.ByteKeyword) || hasToken(node, TokenKind.ShortKeyword)) {
        return { feature: `den Typ '${node.tokens()[0]!.text}'`, advice: "Verwende stattdessen 'int'." };
      }
      return hasToken(node, TokenKind.FloatKeyword)
        ? { feature: "den Typ 'float'", advice: "Verwende stattdessen 'double'." }
        : null;

    case SyntaxKind.LiteralExpr:
      if (!hasToken(node, TokenKind.FloatLiteral)) return null;
      return {
        feature: "Zahlen vom Typ 'float'",
        advice: "Lass das 'f' am Ende weg und verwende den Typ 'double'.",
      };

    case SyntaxKind.CastExpr:
      if (!hasToken(node, TokenKind.Amp)) return null;
      return {
        feature: "die Umwandlung in mehrere Typen zugleich (&)",
        advice: "Nenne in den Klammern nur einen Typ.",
      };

    case SyntaxKind.SwitchExpr:
      if (parent?.kind !== SyntaxKind.MemberAccessExpr && parent?.kind !== SyntaxKind.ArrayAccessExpr) return null;
      if (parent.children()[0] !== node) return null;
      return {
        feature: "'switch' direkt vor einem Punkt oder einer eckigen Klammer",
        advice: "Setze runde Klammern um den ganzen 'switch'.",
      };

    case SyntaxKind.SwitchLabel:
      if (hasChild(node, SyntaxKind.TypePattern)) {
        return {
          feature: "Typen hinter 'case'",
          advice: "Prüfe den Typ mit 'if' und 'instanceof'.",
        };
      }
      return node.children().some((c) => c.kind === SyntaxKind.LiteralExpr && hasToken(c, TokenKind.NullKeyword))
        ? { feature: "'case null'", advice: "Prüfe vor dem 'switch' mit 'if', ob der Wert null ist." }
        : null;

    default:
      return null;
  }
}

/** `reservedNames`: names an own class must not have. */
export function findUnsupportedSyntax(root: SyntaxNode, reservedNames: readonly string[]): readonly UnsupportedSyntax[] {
  const found: UnsupportedSyntax[] = [];
  const visit = (node: SyntaxNode, parent: SyntaxNode | null): void => {
    const finding = checkNode(node, parent, reservedNames);
    if (finding !== null) found.push({ node, ...finding });
    for (const child of node.children()) visit(child, node);
  };
  visit(root, null);
  return found;
}
