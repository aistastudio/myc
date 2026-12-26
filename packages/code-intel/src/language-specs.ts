/**
 * Built-in language support. Keep the metadata independent of filesystem and
 * parser modules so init, CLI help and MCP can use it without loading WASM.
 */
export type DefKind =
  | "function" | "class" | "method" | "type" | "interface" | "enum"
  | "variant" | "module" | "macro" | "constant" | "static";

interface GrammarPin {
  readonly sha256: string;
  readonly bytes: number;
}

export const GRAMMAR_PINS = {
  typescript: { sha256: "8515404dceed38e1ed86aa34b09fcf3379fff1b4ff9dd3967bcd6d1eb5ac3d8f", bytes: 2_342_690 },
  tsx: { sha256: "6aa3b2c70e76f5d48eafef1093e9c4de383e13f2fdde2f4e9b98a378f6a8f1b6", bytes: 2_411_272 },
  javascript: { sha256: "63812b9e275d26851264734868d27a1656bd44a2ef6eb3e85e6b03728c595ab5", bytes: 647_334 },
  python: { sha256: "9056d0fb0c337810d019fae350e8167786119da98f0f282aceae7ab89ee8253b", bytes: 476_105 },
  c_sharp: { sha256: "6266a7e32d68a3459104d994dc848df15d5672b0ea8e86d327274b694f8e6991", bytes: 3_978_594 },
  java: { sha256: "637aac4415fb39a211a4f4292d63c66b5ce9c32fa2cd35464af4f681d91b9a1f", bytes: 430_239 },
  rust: { sha256: "4409921a70d0aa5bec7d1d7ce809a557a8ee1cf6ace901e3ac6a76e62cfea903", bytes: 818_756 },
  go: { sha256: "9963ca89b616eaf04b08a43bc1fb0f07b85395bec313330851f1f1ead2f755b6", bytes: 235_957 },
} as const satisfies Readonly<Record<string, GrammarPin>>;

export type GrammarName = keyof typeof GRAMMAR_PINS;

interface LanguageSpec {
  readonly grammar: GrammarName;
  readonly extensions: readonly string[];
  readonly kinds: Readonly<Record<string, DefKind>>;
  readonly declarators?: boolean;
  readonly methodByParent?: readonly string[];
  readonly syntax?: "rust" | "go";
  /** Bump when unchanged files must be reparsed. Existing ledger rows start at 0. */
  readonly revision?: number;
}

/**
 * Одна таблица на семейство грамматик. `js`/`jsx` берут ту же таблицу, что
 * `ts`/`tsx`, и это НЕ «js получил типы»: грамматика javascript узлов
 * `interface_declaration`, `enum_declaration` и `type_alias_declaration` не
 * порождает вовсе. Пропуск типовых форм в js — свойство грамматики, а не
 * второй список, который разойдётся с первым.
 */
const JSTS_KINDS: Readonly<Record<string, DefKind>> = {
  function_declaration: "function",
  generator_function_declaration: "function",
  class_declaration: "class",
  abstract_class_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  type_alias_declaration: "type",
  method_definition: "method",
};

const PY_KINDS: Readonly<Record<string, DefKind>> = {
  function_definition: "function",
  class_definition: "class",
};

/**
 * C# называет виды узлов сам, в отличие от python, где метод — та же
 * `function_definition` внутри класса. Поэтому `methodByParent` пуст.
 *
 * Чего здесь НЕТ, и это решение, а не пропуск:
 *   - свойство и поле (`property_declaration`, `field_declaration`) — не
 *     метод и не тип; отдельного вида в `DefKind` для них нет, и называть
 *     свойство методом значило бы соврать в скелете;
 *   - индексатор и оператор — у грамматики нет поля `name` (`this`, `+`),
 *     `listDefs` такое определение всё равно выбрасывает;
 *   - член перечисления — определение есть у самого `enum`, как в ts.
 * Конструктор и деструктор — методы: имя у них есть (имя типа).
 */
const CS_KINDS: Readonly<Record<string, DefKind>> = {
  class_declaration: "class",
  record_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  struct_declaration: "type",
  record_struct_declaration: "type",
  delegate_declaration: "type",
  method_declaration: "method",
  constructor_declaration: "method",
  destructor_declaration: "method",
  local_function_statement: "function",
};

/**
 * Java, как и C#, называет виды узлов сам, поэтому `methodByParent` пуст.
 *
 * Чего здесь НЕТ, и это решение, а не пропуск:
 *   - поле (`field_declaration`) — не метод и не тип; отдельного вида в
 *     `DefKind` для него нет, и называть поле методом значило бы соврать в
 *     скелете (ровно как свойство в C#);
 *   - лямбда (`lambda_expression`) — безымянная, объявлять нечего;
 *   - член перечисления (`enum_constant`) и элемент аннотации
 *     (`annotation_type_element_declaration` — нет, он ИМЕЕТ имя и объявлен
 *     как метод, как метод интерфейса) — определение есть у самого `enum`,
 *     как в ts и в C#.
 * Конструктор — метод: имя у него есть (имя типа).
 */
const JAVA_KINDS: Readonly<Record<string, DefKind>> = {
  class_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  record_declaration: "class",
  annotation_type_declaration: "interface",
  method_declaration: "method",
  constructor_declaration: "method",
  annotation_type_element_declaration: "method",
};

const RUST_KINDS: Readonly<Record<string, DefKind>> = {
  function_item: "function",
  function_signature_item: "function",
  struct_item: "type",
  union_item: "type",
  enum_item: "enum",
  enum_variant: "variant",
  trait_item: "interface",
  type_item: "type",
  associated_type: "type",
  mod_item: "module",
  macro_definition: "macro",
  const_item: "constant",
  static_item: "static",
};

const GO_KINDS: Readonly<Record<string, DefKind>> = {
  function_declaration: "function",
  method_declaration: "method",
  method_spec: "method",
  type_spec: "type",
  type_alias: "type",
};

const specs = {
  ts: { grammar: "typescript", extensions: [".ts"], kinds: JSTS_KINDS, declarators: true },
  tsx: { grammar: "tsx", extensions: [".tsx"], kinds: JSTS_KINDS, declarators: true },
  js: { grammar: "javascript", extensions: [".js", ".mjs", ".cjs"], kinds: JSTS_KINDS, declarators: true },
  jsx: { grammar: "javascript", extensions: [".jsx"], kinds: JSTS_KINDS, declarators: true },
  py: { grammar: "python", extensions: [".py"], kinds: PY_KINDS, methodByParent: ["block"] },
  cs: { grammar: "c_sharp", extensions: [".cs"], kinds: CS_KINDS },
  java: { grammar: "java", extensions: [".java"], kinds: JAVA_KINDS },
  rust: { grammar: "rust", extensions: [".rs"], kinds: RUST_KINDS, syntax: "rust" },
  go: { grammar: "go", extensions: [".go"], kinds: GO_KINDS, syntax: "go", revision: 1 },
} as const satisfies Readonly<Record<string, LanguageSpec>>;

export type LangId = keyof typeof specs;
export const LANGUAGES: Readonly<Record<LangId, LanguageSpec>> = specs;
export const LANGUAGE_IDS: readonly LangId[] = Object.keys(LANGUAGES) as LangId[];
export const LANG_BY_EXT: ReadonlyMap<string, LangId> = new Map(
  LANGUAGE_IDS.flatMap((id) => LANGUAGES[id].extensions.map((ext) => [ext, id] as const)),
);

export function languageId(value: string): LangId | undefined {
  const name = value.trim().toLowerCase();
  if (Object.hasOwn(LANGUAGES, name)) return name as LangId;
  return LANG_BY_EXT.get(name.startsWith(".") ? name : `.${name}`);
}

/** Include extension labels found in ledgers predating support for a language. */
export function languageLabels(values: readonly string[]): string[] {
  const labels = new Set<string>();
  for (const raw of values) {
    const name = raw.trim().toLowerCase();
    const id = languageId(name);
    const ids = id !== undefined ? [id] : LANGUAGE_IDS.filter((lang) => LANGUAGES[lang].grammar === name);
    if (ids.length === 0) labels.add(name.replace(/^\./, ""));
    for (const lang of ids) {
      labels.add(lang);
      for (const ext of LANGUAGES[lang].extensions) labels.add(ext.slice(1));
    }
  }
  return [...labels];
}

export function syntaxKey(lang: string, fileHash: string): string {
  const revision = Object.hasOwn(LANGUAGES, lang) ? (LANGUAGES[lang as LangId].revision ?? 0) : 0;
  return revision === 0 ? "" : `${revision}:${fileHash}`;
}
