declare module "struktolab/core" {
  export const DOCUMENT_VERSION: number;
  export const KEYWORDS_DE: Record<string, unknown>;
  export const KEYWORDS_EN: Record<string, unknown>;
  export const TRANSLATIONS: Record<string, Record<string, string>>;

  export interface StruktolabNode {
    readonly type: string;
    readonly id?: string;
    readonly text?: string;
    readonly followElement?: StruktolabNode | null;
    readonly trueChild?: StruktolabNode | null;
    readonly falseChild?: StruktolabNode | null;
    readonly child?: StruktolabNode | null;
    readonly [key: string]: unknown;
  }

  export interface StruktolabDocumentSettings {
    readonly lang: "de" | "en";
    readonly fontSize: string;
    readonly colorMode: "color" | "bw";
    readonly scale: string;
    readonly codeMode: "pseudocode" | "java" | "python" | "javascript" | "none";
    readonly hideCode?: boolean;
  }

  export interface StruktolabDocument {
    readonly version: number;
    readonly model: StruktolabNode | null;
    readonly settings: StruktolabDocumentSettings;
    readonly code?: {
      readonly lang: string;
      readonly text: string;
    };
  }

  export class CodeParseError extends Error {
    readonly line?: number;
  }

  export function emptyDocument(): StruktolabDocument;
  export function parsePseudocode(
    source: string,
    keywords?: Record<string, unknown>,
  ): StruktolabNode | null;
  export function treeToPseudocode(
    model: StruktolabNode | null,
    keywords?: Record<string, unknown>,
  ): string;
  export function generateCode(
    model: StruktolabNode | null,
    language: "python" | "java" | "javascript",
  ): string;
  export function parseJava(source: string, options?: { lang?: "de" | "en" }): StruktolabNode | null;
  export function parsePython(source: string, options?: { lang?: "de" | "en" }): StruktolabNode | null;
  export function parseJavaScript(source: string, options?: { lang?: "de" | "en" }): StruktolabNode | null;
  export function stripInsertNodes(model: StruktolabNode | null): StruktolabNode | null;
  export function cloneTree<T extends StruktolabNode | null>(model: T): T;
  export function serializeDocument(editor: unknown): StruktolabDocument;
  export function applyDocument(editor: unknown, doc: unknown): boolean;
}

declare module "struktolab/editor" {
  import type {
    StruktolabDocument,
    StruktolabNode,
  } from "struktolab/core";

  export interface StruktolabEditorElement extends HTMLElement {
    tree: StruktolabNode | null;
    pseudocode: string;
    codeMode: string;
    codeHidden: boolean;
    /** Code as typed, even if it does not parse; null when the diagram alone reproduces it. */
    readonly codeSnapshot: { readonly lang: string; readonly text: string } | null;
    saveJSON(): string;
    loadJSON(json: string): void;
    toDocument(): StruktolabDocument;
    fromDocument(doc: unknown): boolean;
    undo(): void;
    redo(): void;
    readonly canUndo: boolean;
    readonly canRedo: boolean;
    /** Library internal: set while typed code waits to be parsed. */
    readonly _debounceTimer?: ReturnType<typeof setTimeout> | null;
    /** Library internal: parses typed code now and fires `change` if it is readable. */
    _syncPseudocodeToTree?(): void;
  }

  export const StruktolabEditor: CustomElementConstructor;
  export const DOCUMENT_VERSION: number;
  export function serializeDocument(editor: StruktolabEditorElement): StruktolabDocument;
  export function applyDocument(editor: StruktolabEditorElement, doc: unknown): boolean;
  export function emptyDocument(): StruktolabDocument;
  export function renderStructogramSVG(model: StruktolabNode | null, options?: Record<string, unknown>): SVGSVGElement;
}

declare module "struktolab/renderer" {
  import type { StruktolabNode } from "struktolab/core";

  export interface StruktolabRendererElement extends HTMLElement {
    tree: StruktolabNode | null;
    pseudocode: string;
    loadCode(code: string, lang: string): void;
  }

  export const StruktolabRenderer: CustomElementConstructor;
  export function renderStructogramSVG(model: StruktolabNode | null, options?: Record<string, unknown>): SVGSVGElement;
}
