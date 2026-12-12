import { h } from "preact";
import type { ThemeId } from "@oide/contracts";
import type {
  WorkbenchInspectorTab,
  WorkbenchModule,
  WorkbenchToolbarAction,
} from "@oide/ui";
import { StruktogrammView } from "./StruktogrammView.js";
import {
  createDefaultStruktogrammDocument,
  extractStruktogrammPseudocode,
  parseStruktogrammDocument,
  serializeStruktogrammDocument,
} from "./struktogramm-doc.js";

export * from "./struktogramm-doc.js";
export * from "./StruktogrammView.js";

export interface CreateStruktogrammModuleOptions {
  readonly value: string;
  readonly theme: ThemeId;
  readonly onChange?: (nextJson: string) => void;
  readonly readOnly?: boolean;
  readonly pseudocodeLock?: boolean;
  readonly toolbarActions?: readonly WorkbenchToolbarAction[];
  readonly extraInspectorTabs?: readonly WorkbenchInspectorTab[];
}

/**
 * Creates a live `WorkbenchModule` instance for the Struktogramm module.
 */
export function createStruktogrammModule(
  options: CreateStruktogrammModuleOptions,
): WorkbenchModule {
  const parsed = parseStruktogrammDocument(options.value);
  const doc = parsed.ok ? parsed.doc : parsed.fallback;
  const pseudocode = extractStruktogrammPseudocode(doc);

  return {
    id: "struktogramm",
    kind: "struktogramm",
    title: "Struktogramm (Nassi-Shneiderman)",
    ...(options.toolbarActions !== undefined
      ? { toolbarActions: options.toolbarActions }
      : {}),
    PrimaryView: () =>
      h(StruktogrammView, {
        value: options.value,
        theme: options.theme,
        ...(options.onChange !== undefined ? { onChange: options.onChange } : {}),
        ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
        ...(options.pseudocodeLock !== undefined
          ? { pseudocodeLock: options.pseudocodeLock }
          : {}),
      }),
    InspectorTabs: [
      {
        id: "pseudocode",
        labelDe: "Pseudocode",
        render: () =>
          h(
            "pre",
            {
              class: "oide-code",
              style: { margin: 0, padding: "12px", whiteSpace: "pre-wrap" },
            },
            pseudocode.length > 0 ? pseudocode : "(Leeres Struktogramm)",
          ),
      },
      ...(options.extraInspectorTabs ?? []),
    ],
  };
}

/**
 * Default static `WorkbenchModule` descriptor for `@oide/edu-modules/struktogramm`.
 */
export const struktogrammModule: WorkbenchModule = createStruktogrammModule({
  value: serializeStruktogrammDocument(createDefaultStruktogrammDocument()),
  theme: "light",
});
