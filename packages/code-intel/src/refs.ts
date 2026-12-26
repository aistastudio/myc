/**
 * ССЫЛКИ: вхождение имени с МЕСТОМ и ВЛАДЕЛЬЦЕМ (memory-e34bfse29jdw).
 *
 * ЧЕГО НЕ ХВАТАЛО. `code_defs` знает, ГДЕ символ объявлен; `code_refs` знает,
 * СКОЛЬКО раз имя встречается в репозитории (`\bNAME\b` по тексту, счётчик без
 * файла и строки). Ни то, ни другое не отвечает на «кто зовёт»: для этого
 * нужна третья вещь — вхождение, у которого есть путь, строка и ИМЯ
 * ОХВАТЫВАЮЩЕГО СИМВОЛА. Именно охватывающий символ превращает список
 * совпадений в граф: `listDefs` ← `drainBatch`, а не `listDefs` ← «строка 721».
 *
 * ГРАНИЦА, КОТОРУЮ ЗДЕСЬ ПРОВЕЛИ. Слева — текстовый счёт (`code_refs`): любое
 * вхождение имени, включая комментарии и строковые литералы. Справа — полная
 * семантика: разрешение импортов, псевдонимы, типы, области видимости. Мы
 * стоим посередине и берём СИНТАКСИЧЕСКИЕ вхождения в позиции ИСПОЛЬЗОВАНИЯ:
 * то, что грамматика назвала идентификатором в выражении, типе или импорте, —
 * и не берём объявления этого же имени (они уже в `code_defs`).
 *
 * Что даёт эта граница по сравнению с текстом, замерено на этом репозитории:
 *   - комментарии и строки отсекаются грамматикой, а не эвристикой; на
 *     `listDefs` graft показывает два вхождения в комментариях как вызовы —
 *     у нас их нет;
 *   - у каждой ссылки есть вид (`call`/`new`/`type`/`import`/`read`/`prop`):
 *     «вызвал» и «упомянул в типе» перестают быть одним числом;
 *   - у каждой ссылки есть владелец, и он согласован с `code_defs` — обе
 *     стороны считает `defAt` из `symbols.ts`, одна таблица правил на двоих.
 *
 * ЧЕГО ЭТОТ РАЗБОР НЕ РАЗЛИЧАЕТ (список честный, а не список забытого):
 *   1. Одноимённые методы разных классов: `a.close()` и `b.close()` — две
 *      ссылки на имя `close`, и чей это `close`, здесь не решается.
 *   2. Импорты и псевдонимы: `import { a as b }` даёт ссылку на `a` (вид
 *      `import`), но последующие `b()` записаны как `b` — связь `b → a` не
 *      восстанавливается.
 *   3. Локальные переменные и параметры от глобальных имён: `const parse =
 *      …; parse(x)` даст ссылку на имя `parse` наравне с вызовом чужой
 *      функции `parse`. Объявление локали при этом не записывается —
 *      записывается только её ЧТЕНИЕ.
 *   4. Строки и комментарии: их здесь нет вовсе. Это отличие ОТ graft, а не
 *      от истины, но в обе стороны: имя, упомянутое только в комментарии,
 *      нашим `callers` не найдётся.
 *   5. Динамику: `obj[name]()`, `eval`, строковые ключи — вне разбора.
 *   6. Два вхождения одного имени на одной строке в одной роли — одна
 *      ссылка (см. дедуп ниже).
 */

import {
  defAt,
  defNameOf,
  defOf,
  parserForLang,
  type Def,
  type DefsOptions,
  type LangId,
  type TSNode,
} from "./symbols.ts";
import { LANGUAGES } from "./language-specs.ts";

// ---------------------------------------------------------------------------
// Контракт
// ---------------------------------------------------------------------------

/**
 * Роль вхождения. Не косметика: `callers` без вида не отличает вызов от
 * совпадения имени поля, а это разница между ребром графа и шумом.
 *
 * `read` — имя прочитано как значение (`const p = listDefs`, `arr.map(fn)`);
 * именно этим ссылка отличается от «вызвал», и терять её нельзя: передача
 * функции значением — такое же ребро, просто отложенное.
 * `prop` — обращение к полю без вызова (`obj.field`); самый шумный вид,
 * выделен отдельно ровно чтобы читатель мог его отбросить.
 */
export type RefKind = "call" | "new" | "type" | "import" | "read" | "prop";

export interface Ref {
  /** Имя, на которое ссылаются. */
  readonly name: string;
  /** 1-based строка вхождения — как в `file:line`, который агент кликает. */
  readonly line: number;
  readonly kind: RefKind;
  /**
   * Имя охватывающего определения; пусто — верхний уровень файла (импорты,
   * объявления констант). Пустая строка, а не null: у `code_defs` имени «нет»
   * не бывает, и NULL в ключе поиска был бы третьим состоянием без смысла.
   */
  readonly from: string;
  /**
   * `span_start` охватывающего определения (0 — верхний уровень файла).
   * Вместе с `from` это ТОЧНЫЙ ключ строки `code_defs` (repo, path, name,
   * span_start): одноимённых определений в файле может быть несколько, и без
   * начала спана владелец указывал бы на любое из них.
   */
  readonly fromStart: number;
}

/**
 * Один разобранный файл: определения и ссылки. Тип назван, потому что он
 * едет через границу воркера пула — там форма ответа обязана быть договором,
 * а не выводом типа из места вызова.
 */
export interface ParsedFile {
  readonly defs: Def[];
  readonly refs: Ref[];
}

export interface RefsOptions extends DefsOptions {
  /**
   * МУТАЦИЯ приёмки: владелец не считается — каждая ссылка приписывается
   * файлу. Ровно то, что отличает граф вызовов от `grep -n`: с этим флагом
   * ссылки на месте, места на месте, а «кто зовёт» больше нет. Краснеют все
   * проверки охватывающего символа — тем и показывают, что проверяют его, а
   * не факт находки.
   */
  readonly naiveOwner?: boolean;
}

// ---------------------------------------------------------------------------
// Правила: какой узел считать ссылкой
// ---------------------------------------------------------------------------

/** Узлы-имена, которые вообще могут оказаться ссылкой. */
const NAME_NODES: ReadonlySet<string> = new Set([
  "identifier",
  "type_identifier",
  "property_identifier",
  "shorthand_property_identifier",
]);

/**
 * Родители, у которых ребёнок-идентификатор — ОБЪЯВЛЕНИЕ локального имени, а
 * не использование: параметры и деструктуризация. `function f(listDefs) {}`
 * не ссылается на `listDefs`, он его заслоняет.
 *
 * Имя, объявленное как поле `name` своего родителя (функция, класс, тип,
 * метод, переменная), отсекается отдельно и без списка — грамматика уже
 * назвала его именем. Здесь только формы, где поля `name` нет.
 */
const BINDING_PARENTS: ReadonlySet<string> = new Set([
  // js/ts
  "formal_parameters",
  "required_parameter",
  "optional_parameter",
  "rest_pattern",
  "object_pattern",
  "array_pattern",
  "pair_pattern",
  "object_assignment_pattern",
  "import_clause", // `import Parser from …` — локальное имя, в источнике его нет
  "namespace_import", // `import * as ns` — то же самое
  // python
  "parameters",
  "lambda_parameters",
  "default_parameter",
  "typed_parameter",
  "typed_default_parameter",
  // Только ЦЕЛЬ псевдонима: в `except Err as e` и `with open(f) as fh`
  // локальное имя объявляет `as_pattern_target`, а сам `as_pattern` держит
  // ещё и то, что переименовывают, — а это обычная ссылка. Пока в списке
  // стоял `as_pattern`, класс исключения из `except Err as e` пропадал.
  "as_pattern_target",
  // `using Alias = System.Int32` — `Alias` локальное, `System.Int32` нет.
  "name_equals",
]);

/**
 * Родители, у которых поле `name` — это ССЫЛКА, а не объявление: имя
 * импортируемого символа принадлежит чужому файлу. `import { listDefs }` —
 * такое же вхождение, как вызов, и graft его показывает.
 *
 * `export_specifier` здесь по той же причине и не для симметрии:
 * `export { walkFiles } from "./langs.ts"` — обращение к чужому символу,
 * которое в этом репозитории встречается в каждом барреле. Без него правило
 * «поле name — это объявление» съедало имя, а псевдоним (`langOf as lo`)
 * записывался вместо него — то есть ссылка была не просто потеряна, а
 * заменена на имя, которого в источнике нет.
 */
const IMPORT_PARENTS: ReadonlySet<string> = new Set([
  "import_specifier",
  "export_specifier",
  "aliased_import",
]);

/**
 * Элементы JSX: `<Widget/>` — обращение к компоненту, а грамматика кладёт его
 * имя в поле `name`, то есть туда же, где у объявлений лежит объявляемое имя.
 * Без этого списка вся разметка молча выпадала бы из ссылок: в tsx-файле это
 * половина обращений к чужим символам.
 */
const JSX_ELEMENTS: ReadonlySet<string> = new Set([
  "jsx_opening_element",
  "jsx_self_closing_element",
  "jsx_closing_element",
]);

/** Узлы вызова: js/ts (`call_expression`), python (`call`), csharp (`invocation_expression`), java (`method_invocation`). */
const CALL_NODES: ReadonlySet<string> = new Set([
  "call_expression",
  "call",
  "invocation_expression",
  "method_invocation",
]);

/** Доступ к члену: js/ts (`a.b`) и python (`a.b`). C# — отдельно: поле члена там `name`. */
const MEMBER_NODES: ReadonlySet<string> = new Set(["member_expression", "attribute"]);

// ---------------------------------------------------------------------------
// Разбор
// ---------------------------------------------------------------------------

function fieldIs(parent: TSNode, field: string, node: TSNode): boolean {
  const f = parent.childForFieldName(field);
  return f !== null && f.id === node.id;
}

/** Есть ли у объявления экспорта источник (`export { x } from "…"`)? */
function hasSource(specifier: TSNode): boolean {
  // export_specifier -> export_clause -> export_statement
  const clause = specifier.parent;
  const stmt = clause === null ? null : clause.parent;
  return stmt !== null && stmt.childForFieldName("source") !== null;
}

/** Вызывается ли ЭТОТ узел-член (`a.b` в `a.b()`)? */
function memberIsCallee(member: TSNode): "call" | "new" | null {
  const gp = member.parent;
  if (gp === null) return null;
  if (CALL_NODES.has(gp.type) && fieldIs(gp, "function", member)) return "call";
  if (gp.type === "new_expression" && fieldIs(gp, "constructor", member)) return "new";
  return null;
}

/**
 * Имя пространства имён (`namespace App.Demo`) — объявление, не ссылка.
 * Поднимаемся по `qualified_name`: идентификаторы внутри имени не помечены
 * полем `name`, помечен только весь qualified_name.
 */
function isNamespaceName(node: TSNode): boolean {
  let cur: TSNode = node;
  let parent = node.parent;
  while (parent !== null && parent.type === "qualified_name") {
    cur = parent;
    parent = parent.parent;
  }
  if (parent === null) return false;
  if (parent.type !== "namespace_declaration" && parent.type !== "file_scoped_namespace_declaration") {
    return false;
  }
  return fieldIs(parent, "name", cur);
}

/** Имя внутри `using` — ссылка на чужой тип или пространство имён. */
function isUsingName(node: TSNode): boolean {
  let parent = node.parent;
  while (parent !== null) {
    if (parent.type === "using_directive") return true;
    parent = parent.parent;
  }
  return false;
}

/**
 * `List<Person>`, `obj.Run<int>()`, `new List<string>()`, `Make<int>()`.
 * Имя типа сидит в `generic_name` без поля `name`; вид решает родитель.
 */
function genericNameKind(generic: TSNode): RefKind {
  const gp = generic.parent;
  if (gp === null) return "type";
  if (gp.type === "member_access_expression" && fieldIs(gp, "name", generic)) {
    return memberIsCallee(gp) ?? "prop";
  }
  if (CALL_NODES.has(gp.type) && fieldIs(gp, "function", generic)) return "call";
  if (gp.type === "object_creation_expression" && fieldIs(gp, "type", generic)) return "new";
  return "type";
}

/**
 * Имя пакета (`package app.demo`) — объявление, не ссылка: этот файл и есть
 * то место, где пакет объявляется. Идентификаторы лежат в `scoped_identifier`
 * без поля `name`, поэтому поднимаемся по нему, как `isNamespaceName` у C#.
 */
function isPackageName(node: TSNode): boolean {
  let cur: TSNode = node;
  let parent = node.parent;
  while (parent !== null && parent.type === "scoped_identifier") {
    cur = parent;
    parent = parent.parent;
  }
  return parent !== null && parent.type === "package_declaration";
}

/** Имя внутри `import` — ссылка на чужой тип или пакет. */
function isImportName(node: TSNode): boolean {
  let parent = node.parent;
  while (parent !== null) {
    if (parent.type === "import_declaration") return true;
    parent = parent.parent;
  }
  return false;
}

/**
 * `List<Person>`, `new ArrayList<String>()`. Имя типа сидит в `generic_type` без
 * поля `name`; вид решает родитель: `new` — если `generic_type` стоит в поле
 * `type` объявления объекта, иначе обычный тип.
 */
function javaGenericNameKind(generic: TSNode): RefKind {
  const gp = generic.parent;
  if (gp !== null && gp.type === "object_creation_expression" && fieldIs(gp, "type", generic)) {
    return "new";
  }
  return "type";
}

const RUST_USE_PATH: ReadonlySet<string> = new Set([
  "scoped_identifier",
  "scoped_use_list",
  "use_list",
  "use_as_clause",
  "use_wildcard",
]);

function isRustUsePath(parent: TSNode): boolean {
  let node: TSNode | null = parent;
  while (node !== null && RUST_USE_PATH.has(node.type)) node = node.parent;
  return node?.type === "use_declaration";
}

const RUST_BINDING_PATTERNS: ReadonlySet<string> = new Set([
  "tuple_pattern",
  "slice_pattern",
  "reference_pattern",
  "ref_pattern",
  "mut_pattern",
  "captured_pattern",
  "or_pattern",
  "closure_parameters",
]);

/** Узел вызываемого имени может быть обёрнут в `::<T>`. */
function rustIsCallee(node: TSNode): boolean {
  let callee = node;
  let parent = callee.parent;
  if (parent?.type === "generic_function" && fieldIs(parent, "function", callee)) {
    callee = parent;
    parent = callee.parent;
  }
  return parent !== null && (
    (parent.type === "call_expression" && fieldIs(parent, "function", callee)) ||
    (parent.type === "macro_invocation" && fieldIs(parent, "macro", callee))
  );
}

function rustRefKindOf(node: TSNode): RefKind | null {
  const parent = node.parent;
  if (parent === null) return null;
  const pt = parent.type;

  if (pt === "use_as_clause" || pt === "extern_crate_declaration") {
    if (fieldIs(parent, "alias", node)) return null;
  }
  if (pt === "extern_crate_declaration" || isRustUsePath(parent)) return "import";

  // Аргументы и тела макросов — токены до раскрытия, а не выражения Rust.
  if (pt === "token_tree" || pt === "token_tree_pattern") return null;
  if (pt === "type_parameters") return null;
  if (pt === "constrained_type_parameter" && fieldIs(parent, "left", node)) return null;
  if (RUST_BINDING_PATTERNS.has(pt) || fieldIs(parent, "pattern", node)) return null;
  if (pt === "match_pattern" && !fieldIs(parent, "condition", node)) return null;
  if (pt === "tuple_struct_pattern") return fieldIs(parent, "type", node) ? "type" : null;

  if (pt === "scoped_identifier" && fieldIs(parent, "name", node)) {
    if (rustIsCallee(parent)) return "call";
    const context = parent.parent;
    if (context?.type === "tuple_struct_pattern" && fieldIs(context, "type", parent)) return "type";
    return "read";
  }
  if (pt === "field_expression" && fieldIs(parent, "field", node)) {
    return rustIsCallee(parent) ? "call" : "prop";
  }
  if (pt === "scoped_type_identifier" && fieldIs(parent, "name", node)) return "type";
  if (pt === "struct_expression" && fieldIs(parent, "name", node)) return "type";
  if (pt === "field_pattern" || pt === "field_initializer") {
    if (fieldIs(parent, "name", node)) return "prop";
  }
  if (fieldIs(parent, "name", node)) return null;
  if (rustIsCallee(node)) return "call";
  if (node.type === "type_identifier" || fieldIs(parent, "type", node)) return "type";
  return "read";
}

/**
 * Роль вхождения, или null — это не ссылка (объявление, параметр, ключ
 * объектного литерала).
 */
function goRefKindOf(node: TSNode): RefKind | null {
  const parent = node.parent;
  if (parent === null || parent.childrenForFieldName("name").some((name) => name.id === node.id)) return null;
  if (parent.type === "selector_expression" && fieldIs(parent, "field", node)) {
    return memberIsCallee(parent) ?? "prop";
  }
  if (parent.type === "expression_list" && parent.parent !== null) {
    const statement = parent.parent;
    if ((statement.type === "short_var_declaration" || statement.type === "range_clause") &&
        fieldIs(statement, "left", parent)) return null;
  }
  if (parent.type === "call_expression" && fieldIs(parent, "function", node)) return "call";
  if (node.type === "type_identifier") return "type";
  if (parent.type === "import_spec" || parent.type === "label_name") return null;
  return node.type === "field_identifier" ? "prop" : "read";
}

function refKindOf(node: TSNode): RefKind | null {
  const parent = node.parent;
  if (parent === null) return null;
  const pt = parent.type;

  // `import { a as b }`: `a` — имя в чужом файле (ссылка), `b` — локальный
  // псевдоним, которого там нет (не ссылка).
  if (IMPORT_PARENTS.has(pt)) {
    if (!fieldIs(parent, "name", node)) return null;
    // `export { local }` без `from` — обращение к СВОЕМУ имени, а не к чужому
    // модулю. Вид здесь не украшение: `import` в ответе означает «пришло
    // извне», и повесить его на локальный реэкспорт значит соврать про место.
    return pt === "export_specifier" && !hasSource(parent) ? "read" : "import";
  }
  // Имя элемента JSX — обращение к компоненту, а не объявление.
  if (JSX_ELEMENTS.has(pt)) return fieldIs(parent, "name", node) ? "read" : null;
  // Имя атрибута JSX (`prop=`) — то же, что ключ объектного литерала.
  if (pt === "jsx_attribute") return null;
  if (BINDING_PARENTS.has(pt)) return null;
  // C#: у `variable_declarator` нет поля `name`, объявляемый identifier —
  // прямой ребёнок. В js/ts поле `name` есть, а инициализатор — поле
  // `value` ТОГО ЖЕ узла (`const alias = helper`). Глушить весь узел
  // значит потерять `helper`. Глушим всё, кроме `value`.
  if (pt === "variable_declarator" && !fieldIs(parent, "value", node)) return null;

  // C#. Поле `name` у члена (`a.b`) и у атрибута (`[Obsolete]`) — это
  // ССЫЛКА, а общее правило ниже считает любое поле `name` объявлением.
  // Узлы есть только в грамматике c_sharp, js/ts/python их не порождают
  // (член там `property` / `attribute`-поле, не узел `member_access_expression`).
  if (pt === "member_access_expression") {
    if (fieldIs(parent, "name", node)) return memberIsCallee(parent) ?? "prop";
    return "read";
  }
  if (pt === "generic_name") return genericNameKind(parent);
  if (pt === "type_argument_list") return "type";
  if (pt === "qualified_name" || pt === "alias_qualified_name") {
    if (isNamespaceName(node)) return null;
    if (isUsingName(node)) return "import";
    return "type";
  }
  if (pt === "using_directive") return "import";
  if (pt === "attribute" && fieldIs(parent, "name", node)) return "type";
  if (pt === "object_creation_expression" && fieldIs(parent, "type", node)) return "new";
  // `foreach (var item in items)`: `item` объявлен, `items` прочитан.
  if (pt === "for_each_statement" && fieldIs(parent, "left", node)) return null;

  // ---- java --------------------------------------------------------------
  // Поле `name` у java-узлов ЗАЧАСТУЮ ссылка, а объявление, и наоборот, так
  // что каждая форма разбирается своим правилом. Узлы ниже есть только в
  // грамматике java: у js/ts/python их не порождают.
  //
  // `import java.util.List;` — все части имени в чужем файле, `package
  // app.demo;` — объявление этого самого файла. Порядок важен: `import`
  // проверяется первым, потому что там тоже `scoped_identifier`.
  if (pt === "scoped_identifier" && isImportName(node)) return "import";
  if (isPackageName(node)) return null;
  // `@Deprecated` и `@SuppressWarnings("x")` — имя чужой аннотации, а не
  // объявление, хотя лежит в поле `name`.
  if (pt === "marker_annotation" || pt === "annotation") {
    return fieldIs(parent, "name", node) ? "type" : null;
  }
  // `Helper.run(path)`: `run` — вызов, `Helper` — его владелец (чтение).
  if (pt === "method_invocation") {
    if (fieldIs(parent, "name", node)) return "call";
    return "read";
  }
  // `this.root` и `System.out` — поле члена, в отличие от C#, лежит в поле
  // `field`, а не `name`, поэтому общее правило ниже его не съедает.
  if (pt === "field_access") return "read";
  // `new Person(path)`, `new HashMap<>()`.
  if (pt === "object_creation_expression" && fieldIs(parent, "type", node)) return "new";
  if (pt === "generic_type") return javaGenericNameKind(parent);
  if (pt === "type_arguments") return "type";
  // `for (Person person : people)`: `person` объявлен (поле `name` поймало бы
  // общее правило), `people` прочитан.
  if (pt === "enhanced_for_statement" && fieldIs(parent, "name", node)) return null;
  // `catch (Exception ex)`: `ex` объявлен и поля `name` не имеет — имя
  // занимает `catch_type`, поэтому здесь это молча стало бы чтением.
  if (pt === "catch_formal_parameter" && !fieldIs(parent, "name", node)) return null;
  if (pt === "catch_type" || pt === "throws" || pt === "super_interfaces") return "type";
  // `var` грамматика отдаёт как `type_identifier`, но тип он не называет:
  // выводится из инициализатора. Ссылкой на тип он быть не может.
  if (node.type === "type_identifier" && node.text === "var") return null;

  // Имя собственного объявления: оно уже в `code_defs`, ссылкой не считается.
  if (fieldIs(parent, "name", node)) return null;
  // Ключ объектного литерала (`{ parse: listDefs }`) — не обращение к имени.
  if (pt === "pair" && fieldIs(parent, "key", node)) return null;
  // Имя аргумента по ключу (`f(limit: 1)` в python) — не ссылка на символ.
  if (pt === "keyword_argument" && fieldIs(parent, "name", node)) return null;
  // `catch (e)` объявляет `e`, а не ссылается на него: поля `name` у этой
  // формы нет, поэтому общее правило её не ловит.
  if (pt === "catch_clause" && fieldIs(parent, "parameter", node)) return null;

  if (CALL_NODES.has(pt) && fieldIs(parent, "function", node)) return "call";
  if (pt === "new_expression" && fieldIs(parent, "constructor", node)) return "new";

  if (MEMBER_NODES.has(pt)) {
    const isMemberName =
      fieldIs(parent, "property", node) || fieldIs(parent, "attribute", node);
    if (isMemberName) return memberIsCallee(parent) ?? "prop";
    // Объект (`jobs` в `jobs.claim()`) — обычное чтение имени.
    return "read";
  }

  if (pt === "dotted_name") return "import";
  if (node.type === "type_identifier") return "type";
  // C#: тип в позиции поля `type` (`catch (Exception ex)`, `void M(Repo r)`,
  // базовый список `: IRepo`). `new` уже разобран выше.
  if (fieldIs(parent, "type", node)) return "type";
  if (pt === "base_list") return "type";
  if (pt === "extends_clause" || pt === "implements_clause") return "type";
  if (node.type === "property_identifier") return "prop";
  return "read";
}

/**
 * Ссылки файла в порядке появления.
 *
 * ВЛАДЕЛЕЦ СЧИТАЕТСЯ ПО СТЕКУ, А НЕ ПО ПОПАДАНИЮ В СПАН ПОСЛЕ РАЗБОРА.
 * Ответ тот же (внутреннее определение, чей спан содержит строку), но стек
 * даёт его за один обход и без второй структуры, которая могла бы разойтись
 * с первой. Вложенность честная: ссылка внутри `inner` внутри `outer`
 * принадлежит `inner` — иначе весь файл схлопнулся бы в один узел.
 *
 * ДЕДУП: одна строка на (имя, строка, вид, владелец). Два вызова одного имени
 * в одной строке — одно вхождение: `callers` показывает СТРОКУ, и вторая
 * копия той же строки читателю не сообщает ничего. Замерено: дедуп снимает
 * ~7% строк.
 */
export function listRefs(source: string, lang: LangId, opts: RefsOptions = {}): Ref[] {
  return listDefsAndRefs(source, lang, opts).refs;
}

/**
 * Определения И ссылки за ОДИН разбор — то, чем пользуется индексатор.
 *
 * Раздельные `listDefs` + `listRefs` строили бы дерево дважды, а построение
 * дерева и есть основная цена (7.5 мс на 64 КБ против долей миллисекунды на
 * обход). Стек охватывающих символов всё равно повторяет список определений —
 * значит второй разбор покупал бы ровно ничего.
 *
 * Порядок определений тот же, что у `listDefs` (обход в глубину, предзаказ):
 * это ОДИН обход по одним правилам (`defAt`), а не два похожих.
 */
export function listDefsAndRefs(
  source: string,
  lang: LangId,
  opts: RefsOptions = {},
): ParsedFile {
  const parser = parserForLang(lang);
  const tree = parser.parse(source);
  // Дерево живёт в куче wasm; не освободить — течь на каждом файле.
  try {
    const defs: Def[] = [];
    const out: Ref[] = [];
    const seen = new Set<string>();
    const owners: Array<{ name: string; start: number }> = [];
    const naive = opts.naiveOwner === true;
    const syntax = LANGUAGES[lang].syntax;
    const classify = syntax === "rust" ? rustRefKindOf : syntax === "go" ? goRefKindOf : refKindOf;

    const visit = (node: TSNode): void => {
      let pushed = false;
      const kindOfDef = defAt(node, lang);
      if (kindOfDef !== null) {
        const name = defNameOf(node);
        if (name !== null) {
          defs.push(defOf(name, kindOfDef, node, opts));
          owners.push({ name, start: node.startPosition.row + 1 });
          pushed = true;
        }
      }

      if (NAME_NODES.has(node.type) || (syntax !== undefined && node.type === "field_identifier")) {
        const kind = classify(node);
        if (kind !== null) {
          const text = node.text;
          if (text.length > 0) {
            const owner = naive || owners.length === 0 ? null : owners[owners.length - 1]!;
            const line = node.startPosition.row + 1;
            const from = owner === null ? "" : owner.name;
            const fromStart = owner === null ? 0 : owner.start;
            const key = `${text} ${line} ${kind} ${fromStart}`;
            if (!seen.has(key)) {
              seen.add(key);
              out.push({ name: text, line, kind, from, fromStart });
            }
          }
        }
      }

      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child !== null) visit(child);
      }
      if (pushed) owners.pop();
    };

    visit(tree.rootNode);
    return { defs, refs: out };
  } finally {
    tree.delete();
  }
}
