# recpack

**Колонковий формат для JSON-записів, таблиць, глибоких дельт і архівів шматками: без залежностей, байт у байт.**

[English](https://github.com/Olexan-art/recpack/blob/main/README.md) · Українська

```sh
npm i @hromada/recpack
```

У назви на npm є scope: просте `recpack` npm не приймає, бо воно надто схоже на назву іншого пакета.

На вході масиви JSON-об'єктів, на виході компактний версійований блок. `JSON.stringify` того, що повертається, дає
**той самий рядок, байт у байт**, разом із порядком ключів, числами понад 2^53 і поодинокими сурогатами. Також:
колонки з мільйонів рядків, патчі між двома версіями вкладеного об'єкта і файли будь-якого розміру шматками, що
перевіряються й нарізаються за вмістом. Нічого, крім вбудованого в Node `zlib`.

<img alt="200 сторінок: 1,73 МБ JSON запаковано в 102 КБ, розпаковано байт у байт" src="https://raw.githubusercontent.com/Olexan-art/recpack/main/docs/demo.gif">

<sub>Один блок з усіх 200 сторінок (x16.9); таблиця нижче пакує їх блоками по 50 (x14.6).</sub>

```ts
import { pack, unpack, packTable, unpackTable } from "@hromada/recpack";
const block = pack(records);                                 // { codec: 3, bytes }: колонки + zstd
JSON.stringify(unpack(block)) === JSON.stringify(records);   // завжди true
const file = packTable({ day: days, page: pages, clicks }, { delta: ["day"] });   // Buffer
const { rows, cols } = unpackTable(file, { columns: ["clicks"] });                // лише те, що просите
```

## Вимірювання

Записи: 200 реальних сторінок, зібраних краулером (`test/fixtures/pages-200.jsonl.gz`), блоки по 50, кожен блок
перевірено на точність байт у байт при розпакуванні. AMD Ryzen 9 8945HS, Node 22.22, Windows 11. Відтворити:
`npm ci && npx tsx bench/records.ts`.

| Кодек | Схема | Байтів на запис | Менше за JSON | Пакування / розпакування (МБ JSON за секунду) |
|---|---|---|---|---|
| 1 | JSON lines + zstd 9 | 670 | x12.9 | 81 / 129 |
| 3 | **колонки + zstd 9** (за замовчуванням) | 593 | **x14.6** | 54 / 135 |
| 4 | колонки + brotli 5 | 561 | x15.4 | 52 / 190 |
| 5 | колонки v2 + zstd | 593 | x14.6 | 65 / 174 |

Чесно: на таких записах самий лише zstd уже дає x13, колонки додають ще 13–19 %, а на записах з повторюваною
структурою (URL, часові мітки, переліки) більше. Чого не дає сам zstd, так це точного повернення байт у байт із
колонковою схемою без опису схеми, а також таблиць, які можна читати по одній колонці.

Таблиці (`packTable`), виміряно на вивантаженнях пошукової аналітики:

| Файл | JSON | Таблиця | Запис / читання |
|---|---|---|---|
| Історія день × сторінка, 2,3 мільйона рядків, 149 080 сторінок | 51,2 МБ | 8,8 МБ (x5.8) | 1,3 с / 0,25 с |
| Пари сторінка × запит, 100 000 рядків | 16,3 МБ | 1,1 МБ (x14.4) | 0,16 с / 0,16 с |

Архіви (`archiveFile`, `bench/archive.ts <файл>`): 9,2 МБ JSON lines → 0,73 МБ при пакуванні 367 МБ/с; відео й
зображення зберігаються як є (вони вже стиснуті) на 250+ МБ/с; один байт, вставлений на початку файлу на 16 МБ, зберігає
98 % шматків, нарізаних за вмістом (`cdc`).

## Коли НЕ варто використовувати recpack

- **Потрібні запити.** Це формат, а не база даних: без індексів, без SQL. Беріть SQLite, DuckDB або Parquet.
- **Читати мають інші мови.** Лише TypeScript/Node; формат описаний (FORMAT.md, еталонні вектори в `test/vectors`),
  але читача іншою мовою поки немає. Parquet чи Arrow є всюди.
- **Крихітні дані.** До кількох сотень байтів звичайний JSON + zstd не гірший.
- **Секретність чи автентичність.** recpack не шифрує й не підписує; кладіть його в канал, який це робить (наприклад,
  hromada).
- **Браузери.** Потрібен `node:zlib` із zstd (Node 22.15+).

## Що всередині

| Імпорт | Що | Стабільність |
|---|---|---|
| `@hromada/recpack` | `pack`, `unpack` (і асинхронні), `bestCodec`, `CAPS`, `makeDictionary`, `FormatError` і все нижче | стабільно |
| `@hromada/recpack/table` | `packTable`, `unpackTable` (і асинхронні), `orderBy`, `reorder`: колонки int, decimal, f64, string, bool, null, проєкція, типізовані масиви | стабільно |
| `@hromada/recpack/archive` | `archiveFile`, `extractFile` (і асинхронні), `archiveInfo`, `cdcCut`: будь-який файл шматками по 1 МБ або нарізаними за вмістом, з перевіркою | стабільно |
| `@hromada/recpack/delta` | `patch`, `applyPatch` (глибокий), `digests`, `patchByDigests` | експериментально |
| `@hromada/recpack/columns` | `encodeColumns`, `decodeColumns`, профілі | стабільно |
| `@hromada/recpack/internal` | `Writer`, `Reader` | без гарантій |

- **Кодеки** 1–7: JSON lines або колонки, zstd або brotli; кодек 7 зі словником, названим за його хешем. Номер кодека
  ніколи не використовується повторно; читач, що зустрів незнайомий, кидає `FormatError`. Сторони обмінюються `CAPS` і
  надсилають лише те, що інша сторона вміє розпакувати (`bestCodec`).
- **Колонки**: булеві значення як біти, цілі як zigzag varint, ISO-час як дельти, hex і base64 як байти, повторювані
  рядки як словник, URL як номери, порядок ключів об'єктів як «форми». **Профіль** називає поля, що зазвичай дорівнюють
  функції від інших; він змінює лише розмір, а не те, що повертається.
- **Безпека**: будь-яка вада блоку, таблиці чи архіву — це `FormatError`, ніколи інший виняток; кожен декодер має
  ліміти за замовчуванням (`maxBytes`, `maxValues`, `maxRows`, `maxTotalBytes`; `extractFile` зупиняється на 20 ГіБ,
  якщо не сказано інакше). Подробиці: [SECURITY.md](https://github.com/Olexan-art/recpack/blob/main/SECURITY.md).

Байтова схема: [FORMAT.md](https://github.com/Olexan-art/recpack/blob/main/FORMAT.md). Зміни: [CHANGELOG.md](https://github.com/Olexan-art/recpack/blob/main/CHANGELOG.md). Для агентів і LLM: [AGENTS.md](https://github.com/Olexan-art/recpack/blob/main/AGENTS.md),
[llms.txt](https://github.com/Olexan-art/recpack/blob/main/llms.txt). Ці документи — англійською.

## Розробка

```sh
npm ci && npm test        # 58 тестів; npm run typecheck, npm run lint, npm run build
```

Node 22.15 або новіший (zstd у `node:zlib`). Без залежностей. recpack виріс зі сховища краулера застосунку GLLmolfar.
Ліцензія: Apache-2.0.
