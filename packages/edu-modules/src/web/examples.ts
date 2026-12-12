import {
  WEB_SCHEMA_VERSION,
  serializeWebProjectDocument,
  type WebProjectDocument,
} from "./web-doc.js";

export type WebPresetId = "business-card" | "color-game";

export interface WebPreset {
  readonly id: WebPresetId;
  readonly labelDe: string;
  readonly descriptionDe: string;
  readonly document: WebProjectDocument;
}

const BUSINESS_CARD_DOC: WebProjectDocument = {
  schema: WEB_SCHEMA_VERSION,
  entryHtml: "index.html",
  meta: {
    title: "Interaktive Visitenkarte",
  },
  files: [
    {
      path: "index.html",
      mimeType: "text/html;charset=utf-8",
      content: `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <title>Interaktive Visitenkarte</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <main class="card">
    <div class="avatar" aria-hidden="true">IW</div>
    <h1>Kim Beispiel</h1>
    <p class="role">Diffkurs Informatik · Klasse 9</p>
    <p id="status" class="status">Status: Bereit für Web-Projekte</p>
    <button id="toggle-btn" type="button">Farbschema wechseln</button>
  </main>
  <script type="module" src="app.js"></script>
</body>
</html>
`,
    },
    {
      path: "style.css",
      mimeType: "text/css;charset=utf-8",
      content: `body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  font-family: system-ui, sans-serif;
  background: #f1f5f9;
  color: #0f172a;
}

.card {
  width: min(340px, 90vw);
  padding: 24px;
  border-radius: 16px;
  background: #ffffff;
  box-shadow: 0 12px 30px rgba(15, 23, 42, 0.12);
  text-align: center;
}

.card.accent {
  background: #0f172a;
  color: #f8fafc;
}

.avatar {
  width: 64px;
  height: 64px;
  margin: 0 auto 12px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-weight: 700;
  background: #0072b2;
  color: #ffffff;
}

.role {
  margin: 4px 0 12px;
  opacity: 0.78;
}

button {
  margin-top: 12px;
  padding: 10px 16px;
  border: 0;
  border-radius: 8px;
  background: #009e73;
  color: #ffffff;
  font-weight: 600;
  cursor: pointer;
}
`,
    },
    {
      path: "app.js",
      mimeType: "text/javascript;charset=utf-8",
      content: `const card = document.querySelector(".card");
const btn = document.getElementById("toggle-btn");
const status = document.getElementById("status");
let clicks = 0;

btn?.addEventListener("click", () => {
  clicks += 1;
  card?.classList.toggle("accent");
  if (status) {
    status.textContent = "Farbwechsel: " + clicks + "× geklickt";
  }
});
`,
    },
  ],
};

const COLOR_GAME_DOC: WebProjectDocument = {
  schema: WEB_SCHEMA_VERSION,
  entryHtml: "index.html",
  meta: {
    title: "Mini-Farbspiel",
  },
  files: [
    {
      path: "index.html",
      mimeType: "text/html;charset=utf-8",
      content: `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <title>Mini-Farbspiel</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <main class="game">
    <h1>Finde die Zielfarbe!</h1>
    <p id="target-label">Gesucht: <strong id="target-name">Blau</strong></p>
    <p id="score">Punkte: 0</p>
    <div id="grid" class="grid" role="group" aria-label="Farbfelder"></div>
  </main>
  <script type="module" src="app.js"></script>
</body>
</html>
`,
    },
    {
      path: "style.css",
      mimeType: "text/css;charset=utf-8",
      content: `body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  font-family: system-ui, sans-serif;
  background: #f8fafc;
  color: #0f172a;
}

.game {
  width: min(380px, 92vw);
  text-align: center;
}

.grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 12px;
  margin-top: 16px;
}

.tile {
  height: 96px;
  border: 2px solid #0f172a22;
  border-radius: 12px;
  cursor: pointer;
  font-size: 1rem;
  font-weight: 700;
  color: #ffffff;
}
`,
    },
    {
      path: "app.js",
      mimeType: "text/javascript;charset=utf-8",
      content: `const COLORS = [
  { name: "Blau", hex: "#0072B2" },
  { name: "Orange", hex: "#E69F00" },
  { name: "Grün", hex: "#009E73" },
  { name: "Violett", hex: "#CC79A7" },
];

const grid = document.getElementById("grid");
const targetName = document.getElementById("target-name");
const scoreEl = document.getElementById("score");

let score = 0;
let targetIdx = 0;

function nextRound() {
  targetIdx = (targetIdx + 1) % COLORS.length;
  if (targetName) targetName.textContent = COLORS[targetIdx].name;
}

for (let i = 0; i < COLORS.length; i += 1) {
  const c = COLORS[i];
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tile";
  btn.style.background = c.hex;
  btn.textContent = c.name;
  btn.addEventListener("click", () => {
    if (i === targetIdx) {
      score += 1;
      nextRound();
    } else {
      score = Math.max(0, score - 1);
    }
    if (scoreEl) scoreEl.textContent = "Punkte: " + score;
  });
  grid?.appendChild(btn);
}
`,
    },
  ],
};

export const WEB_PRESETS: readonly WebPreset[] = [
  {
    id: "business-card",
    labelDe: "Interaktive Visitenkarte (HTML + CSS + JS)",
    descriptionDe: "Responsive Karte mit CSS-Klassen und Klick-Event in JavaScript.",
    document: BUSINESS_CARD_DOC,
  },
  {
    id: "color-game",
    labelDe: "Mini-Farbspiel (DOM Events + CSS Grid)",
    descriptionDe: "Kleines Reaktionsspiel mit CSS Grid und dynamischen DOM-Buttons.",
    document: COLOR_GAME_DOC,
  },
];

export function getWebPreset(id: WebPresetId): WebPreset {
  return WEB_PRESETS.find((p) => p.id === id) ?? WEB_PRESETS[0]!;
}

export function createDefaultWebSource(): string {
  return serializeWebProjectDocument(BUSINESS_CARD_DOC);
}
