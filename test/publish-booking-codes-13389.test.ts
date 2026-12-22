/**
 * #13389: `gbrain publish` replaced the word after "Confirmation" instead of the booking code, so an outside reader read
 * "Confirmation: on file: on file: QX7RT2", and "conference" was published as "Confirmation: on file".
 *
 * Protects: no published copy says "on file" beside a readable code; a line whose code cannot be told apart for certain
 * stops the command unless the user says to publish anyway; ordinary words stay as written. HTML, password-protected
 * HTML and --markdown give the reader the same text.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptContent, makeShareable, runPublish } from '../src/commands/publish.ts';
import type { OperationError } from '../src/core/ops/contract.ts';

const refusal = (text: string): OperationError => {
  try { makeShareable(text); } catch (error) { return error as OperationError; }
  throw new Error(`published: ${JSON.stringify(makeShareable(text))}`);
};

describe('a labelled booking code is masked and its label stays', () => {
  for (const [text, shared] of [
    ['Confirmation number: QX7RT2', 'Confirmation number: on file'],
    ['Confirmation code: QXKRTM', 'Confirmation code: on file'],
    ['## Delta Confirmation\n\nQX7RT2', '## Delta Confirmation\n\non file'],
    ['Delta Confirmation\n------------------\n\nQX7RT2', 'Delta Confirmation\n------------------\n\non file'],
    ...['Conf.No.', 'Conf.No', 'Conf.ID', 'Conf.Ref', 'Conf.Code', 'Conf/ID', 'Conf/No', 'ConfNum', 'ConfNr', 'ConfirmationReference', 'CONF.NUMBER'].map(label => [`${label}: QX7RT2`, `${label}: on file`]),
    ...['Conf/ID', 'Conf.No', 'ConfNum'].map(label => [`| Hotel | ${label} |\n|---|---|\n| Alpha | QX7RT2 |`, `| Hotel | ${label} |\n|---|---|\n| Alpha | on file |`]),
    ['Conf.QX7.RT2', 'Conf.on file'],
    ['Confirmation code XKQPLM, seat 12A', 'Confirmation code on file, seat 12A'],
    ['Confirmation no. 4412998', 'Confirmation no. on file'],
    ['Confirmation number is QX7RT2', 'Confirmation number is on file'],
    ['Confirmation #: QX7RT2', 'Confirmation #: on file'],
    ['Confirmation# XKQPLM', 'Confirmation# on file'],
    ['CONFIRMATION NUMBER: QX7RT2', 'CONFIRMATION NUMBER: on file'],
    ['confirmation_number: QX7RT2', 'confirmation_number: on file'],
    ['**Confirmation number:** QX7RT2ZZ', '**Confirmation number:** on file'],
    ['**Confirmation**: QX7RT2', '**Confirmation**: on file'],
    ['__Confirmation__ - QX7RT2', '__Confirmation__ - on file'],
    ['**Confirmation:** `QX7RT2`', '**Confirmation:** `on file`'],
    ['Confirmation: [QX7RT2](https://air.example/trips)', 'Confirmation: [on file](https://air.example/trips)'],
    ['Confirmation: <b>QX7RT2</b>', 'Confirmation: <b>on file</b>'],
    ['Confirmation: QX7-RT2-99A', 'Confirmation: on file'],
    ['Confirmation: 4412 998311', 'Confirmation: on file'],
    ['Confirmation: 44 12 99 83', 'Confirmation: on file'],
    ['Confirmation: AB12', 'Confirmation: on file'],
    ['Confirmation: ab12cd34', 'Confirmation: on file'],
    ['Confirmation: QX7RT2 2026-03-04', 'Confirmation: on file 2026-03-04'],
    ['Conf. QX7RT2', 'Conf. on file'],
    ['Confirmation (hotel): QX7RT2', 'Confirmation (hotel): on file'],
    ['Confirmation for Alice Example: QX7RT2', 'Confirmation for Alice Example: on file'],
    ['Confirmation received: QX7RT2', 'Confirmation received: on file'],
    ['Booking confirmation QX7RT2 / QX7RT3', 'Booking confirmation on file / on file'],
    ['Confirmation: QX7RT2 (hotel), confirmation: XK12PL (car)', 'Confirmation: on file (hotel), confirmation: on file (car)'],
    ['Confirmation: QX7RT2, flight UA1234 on 2026-03-04 at 10:30', 'Confirmation: on file, flight UA1234 on 2026-03-04 at 10:30'],
    ['Confirmation:\nQX7RT2', 'Confirmation:\non file'],
    ['## Confirmation\n\nQX7RT2', '## Confirmation\n\non file'],
    ['Confirmation numbers:\n- QX7RT2\n- Alice: XK12PL', 'Confirmation numbers:\n- on file\n- Alice: on file'],
    ['Invoice INV20231 is paid. Confirmation: QX7RT2', 'Invoice INV20231 is paid. Confirmation: on file'],
    ['| Confirmation | QX7RT2 |', '| Confirmation | on file |'],
    ['| Hotel | Confirmation | Nights |\n|---|---|---|\n| Alpha | QX7RT2 | 3 |\n| Beta | pending | 2 |', '| Hotel | Confirmation | Nights |\n|---|---|---|\n| Alpha | on file | 3 |\n| Beta | pending | 2 |'],
    ['Confirmation: 123abc', 'Confirmation: on file'],
    ['Confirmation: 12-abcd', 'Confirmation: on file'],
    ['Confirmation: 12MARQ', 'Confirmation: on file'],
    ['Confirmation: MARQ12', 'Confirmation: on file'],
    ['Confirmation: 649st', 'Confirmation: on file'],
    ['Confirmation: 1234-56', 'Confirmation: on file'],
    ['| Confirmation | Notes |\n|---|---|\n| QX7RT2 | Confirmation: XK12PL |', '| Confirmation | Notes |\n|---|---|\n| on file | Confirmation: on file |'],
    ['| Confirmation | Notes | Flight |\n|---|---|---|\n| QX7RT2 (confirmation number) | confirmation emailed | UA1234 |', '| Confirmation | Notes | Flight |\n|---|---|---|\n| on file (confirmation number) | confirmation emailed | UA1234 |'],
    ['| Confirmation | Notes |\n|---|---|\n| QX7RT2 | conf123456 |\nConfirmation: XK12PL', '| Confirmation | Notes |\n|---|---|\n| on file | conf on file |\nConfirmation: on file'],
    ['| Confirmation: QX7RT2 | Notes |\n|---|---|\n| Alpha | paid |', '| Confirmation: on file | Notes |\n|---|---|\n| Alpha | paid |'],
    ['ConfirmationQX7RT2', 'Confirmation on file'],
    ['Confirmation:\n123 456', 'Confirmation:\non file'],
    ['Confirmation: 123 456, 789 012', 'Confirmation: on file, on file'],
    ['Confirmation number: 4829.1037', 'Confirmation number: on file'],
    ['Confirmation: 123X-ABCD', 'Confirmation: on file'],
    ['Confirmation: 12ST-ABCD', 'Confirmation: on file'],
    ['Confirmation flight: 84920', 'Confirmation flight: on file'],
    ['Confirmation flight: 123 456', 'Confirmation flight: on file'],
    ['> | Hotel | Confirmation |\n> |---|---|\n> | Hilton | pending |\n> | Delta | QX7RT2 |', '> | Hotel | Confirmation |\n> |---|---|\n> | Hilton | pending |\n> | Delta | on file |'],
    ['Confirmation: QX7&nbsp;RT2', 'Confirmation: on file'],
    ['Confirmation:\n```text\nQX7RT2\n```', 'Confirmation:\n```text\non file\n```'],
    ['Confirmation:\n\n```text\nQX7RT2\n```', 'Confirmation:\n\n```text\non file\n```'],
    ['Conf.123456', 'Conf.on file'],
    ['Conf/QXKRTN', 'Conf/on file'],
    ['ConfirmationAB12', 'Confirmation on file'],
    ['ConfirmationQX7-RT2', 'Confirmation on file'],
    ['Confirmation: QX7\u2011RT2', 'Confirmation: on file'],
    ['Con\u00adfirmation: QX7\u200bRT2', 'Con\u00adfirmation: on file'],
    ['Confirmation: \uff31\uff38\uff17\uff32\uff34\uff12', 'Confirmation: on file'],
    ['Confirmation: QX7RT2 JFK to BOS', 'Confirmation: on file JFK to BOS'],
    ['Confirmation number for flight UA1234: QX7RT2', 'Confirmation number for flight UA1234: on file'],
    ['<table><tr><td>Confirmation</td><td>QX7RT2</td></tr></table>', '<table><tr><td>Confirmation</td><td>on file</td></tr></table>'],
    ['Confirmation: QX7RT2\nUA1234 SFO-JFK 10:30\nHotel Alpha, New York, NY 10012', 'Confirmation: on file\nUA1234 SFO-JFK 10:30\nHotel Alpha, New York, NY 10012'],
    ['{"bookingConfirmation": "QX7RT2"}', '{"bookingConfirmation": "on file"}'],
    ['CONF/QX7RT2', 'CONF/on file'],
    ['CONFIRMATION_NUMBER: QX7RT2', 'CONFIRMATION_NUMBER: on file'],
    ['booking_confirmation: QX7RT2', 'booking_confirmation: on file'],
    ['Conf.: QX7RT2', 'Conf.: on file'],
    ['Reconfirmation: QX7RT2', 'Reconfirmation: on file'],
    ['Booking/Confirmation: QX7RT2', 'Booking/Confirmation: on file'],
    ['ConfirmationUS12345', 'Confirmation on file'],
    ['confID12345', 'conf on file'],
    ['Confirmation: <QX7RT2>', 'Confirmation: <on file>'],
    ['Confirmation (Delta):\nQX7RT2', 'Confirmation (Delta):\non file'],
    ['Confirmation: EUR48291', 'Confirmation: on file'],
    ['Confirmation room: AB1234', 'Confirmation room: on file'],
    ['| Hotel | Confirmation |\n|---|---|\n| Alpha | 1288 |', '| Hotel | Confirmation |\n|---|---|\n| Alpha | on file |'],
    ['## Hotel confirmation\n\n- Alpha: QX7RT2\n- Beta: XK12PL', '## Hotel confirmation\n\n- Alpha: on file\n- Beta: on file'],
    ['Confirmation: QX7RT2\nFlight UA1234 departs 10:30\n1204 Alpha Street, London W1A 1AA\nPhone 555-010-0123', 'Confirmation: on file\nFlight UA1234 departs 10:30\n1204 Alpha Street, London W1A 1AA\nPhone 555-010-0123'],
    ['Hotel booked, conf # ab12cd34.', 'Hotel booked, conf # on file.'],
    ['Hotel booked, conf 123456.', 'Hotel booked, conf on file.'],
    ['conf123456', 'conf on file'],
    ['Flight AB12, confXK12PL.', 'Flight AB12, conf on file.'],
    ['CONFUSA123 and CONFIRMX789', 'CONF on file and CONF on file'],
    ['| Hotel | Confirmation |\n|---|---|\n| A &#124; B | QX7RT2 |', '| Hotel | Confirmation |\n|---|---|\n| A &#124; B | on file |'],
    ['| Hotel &#124; Inn | Confirmation |\n|---|---|\n| Alpha | QX7RT2 |', '| Hotel &#124; Inn | Confirmation |\n|---|---|\n| Alpha | on file |'],
    ['```Confirmation: QX7RT2```', '```Confirmation: on file```'],
    ['| Hotel | Confirmation |\n|---|---|\n| A &#0124; B | QX7RT2 |', '| Hotel | Confirmation |\n|---|---|\n| A &#0124; B | on file |'],
    ['~~~Confirmation: QX7RT2~~~', '~~~Confirmation: on file~~~'],
    ['Confirmation:\n    ```QX7RT2', 'Confirmation:\n    ```on file'],
    ['Booked hotel, Conf.123456.', 'Booked hotel, Conf.on file.'],
    ['Booked hotel, Conf/QXKRTN.', 'Booked hotel, Conf/on file.'],
    ['Conf/AB12CD/EF34GH', 'Conf/on file/on file'],
    ['Conf.QX7_RT2', 'Conf.on file'],
    ...['ConfNo', 'ConfCode', 'ConfNumber', 'ConfID', 'ConfRef', 'ConfirmationNumbers', 'ConfirmationCodes'].map(label => [`${label}: QX7RT2`, `${label}: on file`]),
    ['Confirmation:\n```QX7RT2```', 'Confirmation:\n```on file```'],
  ] as const) test(JSON.stringify(text), () => { expect(makeShareable(text)).toBe(shared); });
});

describe('ordinary words are not codes', () => {
  for (const text of [
    'Needs confirmation.\n\n## Notes\n\nUA1234 lands at 10:30, the file has a SHA256 sum, see ISSUE-12AB34 and lib/AB12CD.',
    'The conference moved.\n\nBadge QX7RT2 opens the door.',
    'We met Alice Example at the conference in Lisbon.',
    'The configuration lives in nginx.conf before the first start.',
    'Confidence: high. Keep the draft confidential.',
    'CONFERENCE AGENDA',
    'Tickets for #conference2027 are out.',
    'Confirmation: pending',
    'CONFIRMATION: PENDING',
    '**Confirmation:** received by post',
    'Confirmation: 2026-03-04',
    'CONFIRMATION LETTER',
    'The order confirmation arrived on Monday.',
    'The confirmation number arrived on Monday.',
    'Confirmation required: 24-hour notice',
    'Order confirmation emailed on 03/04/2027 for $1,250.00.',
    'Confirmation from Alice Example, 12 May 2027 to 15 May 2027 at 10:30 am.',
    'Confirmation: 2 adults, 3 nights, room 1204',
    'CONFLICT and CONFEDERATION, conference2027 and config12345',
    'Confirmation: 12 March 2027',
    'CONFIRMATION OF ATTENDANCE',
    'Edit conf/nginx.conf and etc/conf/site1.conf, then conf/v2/app3.toml',
    '## Confirmation bias\n\n- GPT-4o: strong\n- A1 paper sizes',
    'We need confirmation of the budget.\nThe H100 cluster is late.\nRevenue was $1,200,000 in 2026.',
    'Run it with GBRAIN_DEBUG=1 before you ask for confirmation of week1_already_dismissed.',
    'Confirmation of 12,500 points earned by the 118th member.',
    'Send the confirmation to alice@mail.example by 5 PM.',
    'Flight UA1234, seat 12A. Confirmation pending.',
    'Confirmation: Hilton Garden Inn, Lisbon',
    'Confirmation: OpenTable',
    'Confirmation: phone 5550100123',
    '| CONFIRMATION | ADDRESS |\n|---|---|\n| pending | 1 Alpha Street |',
    'Confirmation of the 3-night stay for $12500.',
    'Conf call at 10:30 with 12 people.',
    'We are waiting for confirmation\nThe budget is 12000 for 2026.',
  ]) test(JSON.stringify(text), () => { expect(makeShareable(text)).toBe(text); });
});

describe('a line whose code is not certain stops the command', () => {
  for (const text of [
    'Confirmation: qxkrtm',
    'Confirmation: QxKrTm',
    'Confirmation number: QXK RTM',
    'Confirmation: AB12 / CD34',
    'Confirmation: qx7 rt2',
    'Confirmation: QX7/RT2',
    'Confirmation: abc 123',
    'Confirmation: **QX7** **RT2**',
    'Conf AB12',
    'Confirmation 1288',
    'Confirmation for Alice QXKRTN',
    'CONFIRMATION FOR ALICE: QXKRTN',
    'CONFIRMATIONQXKRTN',
    'QXKRTN — confirmation number',
    'QX7RT2\nConfirmation number',
    'My confirmation number for Alice\nis QX7RT2 and all is well',
    '## Confirmation\n\nHotel Alpha\n\nQX7RT2',
    'Confirmation: AB12CD\n- XK12PL (car)',
    'Confirmation:\n- Delta: QXKRTN\n- Hilton: AB99CD',
    'Confirmation: https://air.example/manage?id=QX7-RT2',
    'Confirmation: <https://air.example/manage/QX7RT2>',
    '<a href="https://air.example/confirmation?id=QX7RT2">Manage booking</a>',
    '[Manage booking](https://air.example/manage?conf=QX7RT2)',
    'Confirmation: QX7-RT2\nhttps://air.example/checkin/QX7RT2',
    'Confirmation: QX7RT2\nShow QX7-RT2 at check-in',
    'Confirmation: 123 456\nShow 123456 at check-in',
    'Confirmation: [here][1]\n\n[1]: https://air.example/manage/QX7RT2',
    'Confirmation[^1]\n\n[^1]: QX7RT2',
    'Confirmation: <span title="QX7RT2">see</span>',
    'Confirmation: 12MAR',
    'Confirmation of GPT-5 results.',
    'Confirmation: [Manage][]\n\n[Manage]: https://air.example/manage/QX7RT2',
    'Confirmation: [here][1]\n\n[1]:\nhttps://air.example/manage/QX7RT2',
    'Confirmation: [View](https://air.example/manage?id=AB12)',
    'Confirmation: https://air.example/manage/qx7-rt2',
    'Confirmation: [QX7](https://air.example)[RT2](https://air.example)',
    'Confirmation: QX7RT2 JFK to BOS\nUse QX7RT2 at check-in',
    'Confirmation: 123 abc and Bob QX7RT2',
    'Confirmation for Alice AB12 and Bob QX7RT2',
    'Confirmation number QXKR',
    'Confirmation: 482913 77',
    'Confirmation: AB12CD\n- QXKRTN (car)',
    'Confirmation: AB12CD\n- CD1234 (car)',
    'Confirmation: AB12CD\n- 12345 (car)',
    'Confirmation: 15MAY24 and QXK RTM',
    'Confirmation: AB12CD / 15MAY24',
    'Confirmation: AB12CD / QXK_RTM',
    'Confirmation flight AB1234',
    'Confirmation: 123,456 Delta',
    'Confirmation: 12-24-88',
    'Confirmation: V12.345',
    'Confirmation: trip_123456',
    '| Hotel | Confirmation |\n|---|---|\n| Hilton | 15MAY24 |',
    'Confirmation: <span class="code">123</span>-<span class="code">456</span>',
    'Confirmation: <b class="pnr">QX7</b><b class="pnr">RT2</b>',
    'Confirmation: **QX7**RT2',
    ...['**QX7**RT2', '`QX7`-`RT2`', '<span>QX7</span><span>RT2</span>', 'QX7&#45;RT2', 'QX7/RT2', 'QX7\u2011RT2', 'https://air.example/manage/QX7%2DRT2']
      .map(again => `Confirmation: QX7RT2\n\nShow ${again} at check-in`),
    'Confirmation:\n\n- Delta: QXKRTN\n- United: AB12CD',
    'Confirmation:\n\n- Delta: QXKRTN\n\n- United: AB12CD',
    'Confirmation:\n\n```txt\nDelta QX7RT2\n\nHilton AB12CD\n```',
    '## Confirmation\n\n### Flight (Delta)\nQX7RT2',
    'Confirmation\n============\n\nDelta:\nQX7RT2',
    'Confirmation: [Manage][]\n\n[Manage]: https://air.example/manage/QX7RT2\n',
    'Confirmation:\nhttps://air.example/manage?id=QX7-RT2\n',
    'Confirmation:\n\nhttps://air.example/manage?id=QX7-RT2',
    'Confirmation: AB12 JFK to BOS\nUse AB12 at check-in',
    'Confirmation: AB12CD\n- 1234 (car)',
    'Confirmation: AB12CD\n- QXKR (car)',
    '| Hotel | Confirmation |\n|---|---|\n| Alpha | QXKR |',
    'Confirmation: on file QXK_RTM and Bob QX7RT2',
    'Confirmation: AB12CD / trip_123456',
    '| Airline | Confirmation |\n|---|---|\n| Delta | [Manage][1] |\n\n[1]: https://air.example/manage/QX7RT2',
    'Confirmation:\n[Manage][1]\n\n## Notes\n\n[1]: https://air.example/manage/QX7RT2',
    'Confirmation: AB12CD\n- [Manage][1]\n\n## Notes\n\n[1]: https://air.example/manage/QX7RT2',
    '## Confirmation\n\n[Manage][my  trip]\n\n## Notes\n\n[My trip]: https://air.example/manage/QX7RT2',
    ...['QX7-RT2', 'qx7-rt2', 'AB12', '12345', 'QXKRT', '&#81;&#88;&#55;&#82;&#84;&#50;'].map(code => `Confirmation: [Manage](https://air.example/manage/${code})`),
    '[Manage](https://air.example/confirmation/QX7-RT2)',
    'Confirmation: [Manage](/manage/QX7-RT2) and Bob QX7RT2',
    '## Confirmation\n\n```sh\n# details\necho ok\n```\n\nHotel: QX7RT2',
    'Confirmation: QX7RT2\n<a href="https://air.example/manage/&#81;X7RT2">Manage</a>',
    'Confirmation: QX7RT2\nSee https://air.example/manage/%51X7RT2?discount=20%',
    'Confirmation: AB12CD\n[Manage](https://air.example/manage/QX7RT2)',
    ...['manage/QXKR', 'manage?id=QXKR', 'receipts/QX7-RT2.pdf', 'receipts/AB12.pdf', 'manage/QX7_RT2'].map(path => `Confirmation: [Manage](https://air.example/${path})`),
    'Confirmation: [Manage](<https://air.example/manage/QX7 RT2>)',
    'Confirmation: https://air.example/manage/QX7-RT2.',
    'See confirmation https://air.example/manage/QX7-RT2, then check in.',
    'Confirmation: QXKRTN\n\nCheck-in: [Manage](https://air.example/manage/qxkrtn)',
    'Confirmation: qxkr',
    'Confirmation: qxkr and Bob QX7RT2',
    'Confirmation: <QXKR>',
    '| Hotel | Confirmation |\n|---|---|\n| Alpha | QXKR (prepaid) |',
    'Confirmation for Alice QXKR and Bob QX7RT2',
    'Confirmation: AB12CD\n- CD1234 rental car',
    'Confirmation: AB12CD\nRental car: CD1234 Hertz',
    'Confirmation: AB12CD\n- QXK_RTM (car)',
    'Confirmation: AB12CD\n- hotel_1234',
    'Confirmation: AB12CD\n- CD1234 at Hertz',
    'Confirmation: AB12CD\n- CD1234 on Monday',
    'Confirmation: AB12CD\n- Rental car: CD1234 Hertz 14:00',
    'Confirmation: AB12CD\n- CD1234 rental car at 10:30',
    ...['QXK CAN', 'CAN RTM', 'QXK NEW', 'NEW RTM'].flatMap(code => [`Confirmation number: ${code}`, `Confirmation number: ${code} and Bob QX7RT2`]),
    ...['manage?id=AB-12345', 'manage?id=QX7.RTM', 'receipts/receipt-QXKRTN.pdf'].map(path => `Confirmation: https://air.example/${path}`),
    'Confirmation: NICE 123',
    'Confirmation: SAFE 7R2',
    'Confirmation: REF/7R2',
    'Confirmation:\nARE G69',
    'Confirmation: qxar (car)',
    'Confirmation: qxar and Bob QX7RT2',
    'Confirmation:\nDelta QXKRTN',
    '## Confirmation\n\nDelta QXKRTN',
    'Confirmation: Delta qxk-7r2',
    'CONFIRMATION for Alice QXKRTN',
    '## Confirmation\n````md\n```\n# Heading\n````\nHotel: QX7RT2',
    '## Confirmation\n```md\n~~~\n# Heading\n```\nHotel: QX7RT2',
    '<a href="https://air.example/manage?&#99;onf=QX7RT2">Manage</a>',
    '[Manage](https://air.example/manage?%63onf=QX7RT2)',
    'Confirmation: QX7<wbr>RT2',
    'Confirmation: 7,482,113',
    'Confirmation 123 456',
    'Confirmation for Alice Example 123 456',
    '123 456 is my confirmation number',
    'Confirmation for Alice — QXKRTN',
    '| Confirmation (Delta) | QXKRTN |',
    'Confirmation: QX7RT2\nXK12PL',
    '<a href="https://air.example/manage?id=QX7RT2">Confirmation</a>',
    '[Manage booking](https://air.example/manage?id=QX7RT2) — confirmation',
    'Confirmation: https://air.example/manage?pnr=qxkrtm',
    'Confirmation: 123456\nConfirmation: SECRET9-123456 (see 123456)',
    'XKQPLM (confirmation number)',
    'Confirmation via 7234567890',
    '| Confirmation | QX7RT2 |\n|---|---|\n| Hotel | Alpha |',
    '| Confirmation | Notes |\n|---|---|\n| pending | https://air.example/confirmation/QX7RT2 |',
    'Confirmation for Alice Example QX7RT2',
    'CONFIRMATION XKQPLM',
    '## Confirmation (Delta)\n\nQXKRTN',
    '## Delta Confirmation\n\n- Outbound: QX7RT2\n- Manage: [Portal](https://delta.example/manage/QX7RT2)',
    '## Delta Confirmation\n\n| Leg | Code |\n|---|---|\n| SFO-JFK | QX7RT2 |',
    '## Delta Confirmation\n\nUse QXKRTN at the desk.',
    '## Delta Confirmation\n\n### Outbound\n\nQX7RT2',
    ...['482913 77', 'QX7RT2 77'].flatMap(code => [`| Hotel | Confirmation |\n|---|---|\n| Alpha | ${code} |`, `Confirmation:\n${code}`, `Confirmation:\n\n${code}`]),
    'Confirmation: AB99CD\n\n## Packing\n\nWarm socks.\n\n## Return\n\nTell the desk QX7RT2 at noon.',
    'The Conf team booked it.\n\n## Return\n\nTell the desk QX7RT2 at noon.',
    'Conf.QX7 RT2',
    'Conf.123 456',
    'Conf/QX7 RT2',
    'Conf.QXK RTM',
    'Conf.7,482,113',
    'QX7RT2 is my confirmation number',
    'Confirmation: QX7RT2 for Alice, XK12PL for Bob',
    'Confirmation: https://air.example/manage?pnr=QX7RT2',
    'See https://air.example/confirmation/QX7RT2',
    'Trip QX7RT2\n\nConfirmation: QX7RT2',
  ]) {
    test(JSON.stringify(text), () => {
      const error = refusal(text);
      expect(error.code).toBe('confirmation_required');
      expect(error.message).toMatch(/line \d+/);
      expect(error.message).not.toMatch(/QX7RT2|XK12PL|XKQPLM|qxkrtm|QXKRTN|QXK|QX7|CD34|SECRET9|123|7,482|7234567890|AB12|AB99CD|1288|15MAY|12-24|12\.345|CD1234|AB1234|12345|12MAR|GPT|QXKR|RT2|RTM|QX7RT2|482913|77/i);
    });
  }

  test('no code stays readable beside a label, whatever its shape and place', () => {
    const codes = ['QX7RT2', 'qx7rt2', 'AB12', '1234', '482913', 'QXKR', 'QXKRTN', 'QX7-RT2', 'QX7 RT2', 'QXK RTM', '123 456', 'QX7.RT2', 'QX7\u2013RT2', 'QX7\u2011RT2',
      '**QX7**RT2', '`QX7RT2`', '<b>QX7RT2</b>', '(QX7RT2)', '#QX7RT2', 'QX7&nbsp;RT2', 'UA1234', '7,482,113', 'QX7\\-RT2', '12 34 56'];
    const urls = ['https://air.example/manage/QX7RT2', 'https://air.example/manage?id=ab12', '/m/QX7-RT2', 'https://air.example/%51X7RT2', 'https://air.example/manage/482913'];
    const links = urls.flatMap(url => [`<${url}>`, `[Manage](${url})`, `[Manage](<${url}>)`, `[Manage](${url} "My trip")`, `<a href='${url}'>Manage</a>`, `<a class=b href=${url}>Manage</a>`,
      `![pass](${url})`, `[![pass](a.png)](${url})`, `[Manage][1]\n\n# Other\n\n[1]: ${url}`, `[Manage]\n\n# Other\n\n[manage]: <${url}> "My trip"`]);
    const places = ['Confirmation: X', 'Confirmation number X', 'Conf X', 'Confirmation:\nX', 'Confirmation:\n\nX', 'Confirmation:\n\n- Delta: X', '- Confirmation:\n  - X', '## Confirmation\n\nDelta: X',
      'Confirmation\n---\n\nX', '## Delta Confirmation\n\nX', '## Confirmation (Delta)\n\n- Outbound: X', 'Conf.No: X', 'Conf/ID X', '## Confirmation numbers\n\n- Delta X', '| Hotel | Confirmation |\n|---|---|\n| Alpha | X |', '| Hotel | Confirmation |\n|---|---|\n| Alpha | AB99CD / X |',
      '| Confirmation | X |\n|---|---|', '| Trip | Details |\n|---|---|\n| Confirmation | X |', 'Confirmation: on file, X', 'Confirmation: on file (X)', 'Confirmation: AB99CD, X', 'Confirmation: AB99CD and X',
      'Confirmation: AB99CD\nX', 'Confirmation: AB99CD\n- X', 'Confirmation: AB99CD\n- Return: X', 'Confirmation: AB99CD\n- X (car)', 'Confirmation (Delta): X', 'Confirmation for Delta is X', 'X is the confirmation number',
      'X \u2014 confirmation', '> **Confirmation**\n> X', '<td>Confirmation</td>\n<td>X</td>', 'Confirmation:<br>X', '```\nConfirmation: X\n```', '{"confirmation": "X"}', 'confirmation_code: X', 'Confirmation (1 of 2): X',
      'Hotel confirmation on 3 May: X', 'Confirmation: Delta X, Hilton AB99CD'];
    const readable = places.flatMap(place => [...codes, ...links].filter(value => {
      try { return makeShareable(place.replace('X', () => value)).includes(value); } catch (error) { if ((error as OperationError).code !== 'confirmation_required') throw error; return false; }
    }).map(value => place.replace('X', () => value)));
    expect(readable).toEqual([]);
  });

  test('the refusal never prints a code before the one it stops at', () => {
    for (const code of ['QXK CAN', 'NEW RTM', 'NICE 123', 'qxar', 'QXK_RTM', '123 abc', 'QXKR']) expect(refusal(`Confirmation number: ${code} and Bob QX7RT2`).message).toContain('line 1 ("Confirmation number: …")');
  });

  test('names every such line by its number in the page file', () => {
    const page = '---\ntitle: Trip\n---\n# Trip\n\nConfirmation for Alice QX7RT2 [Source: mail]\n\n<!-- note\nmore -->\nPlain line.\n\nConfirmation for [Bob](../people/bob.md) XK12PL\n';
    expect(refusal(page).message).toContain('line 6 ("Confirmation for Alice …"); line 12 ("Confirmation for Bob …")');
  });

  test('numbers the visible line when a comment or the frontmatter holds the same text', () => {
    const line = 'Confirmation for Alice QX7RT2';
    expect(refusal(`---\ntitle: Trip\n---\n<!--\n${line}\n-->\n${line} <!-- checked -->\n`).message).toContain('line 7 ("Confirmation for Alice …")');
  });

  test('numbers the visible line when a gbrain fence holds the same text', () => {
    const line = 'Confirmation for Alice QX7RT2';
    expect(refusal(`# Trip\n\n## Facts\n<!-- gbrain:facts:begin -->\n${line}\n<!-- gbrain:facts:end -->\n\n${line}\n`).message).toContain('line 8 ("Confirmation for Alice …")');
  });

  test('names every line a run with --publish-anyway leaves readable', () => {
    let visible: string[] = [];
    makeShareable('Confirmation:\n- Delta: 1234\n- Hilton: AB99CD', { publishAnyway: true, onVisible: lines => { visible = lines; } });
    expect(visible).toEqual(['line 2 ("- Delta: …")', 'line 3 ("- Hilton: …")']);
    makeShareable('Confirmation:\n\n- Delta: QXKRTN\n- United: AB12CD', { publishAnyway: true, onVisible: lines => { visible = lines; } });
    expect(visible).toEqual(['line 3 ("- Delta: …")', 'line 4 ("- United: …")']);
  });

  test('publishes it as it is when the user says so, and still masks what is certain', () => {
    expect(makeShareable('Confirmation for Alice Example QX7RT2\nConfirmation: XK12PL', { publishAnyway: true })).toBe('Confirmation for Alice Example QX7RT2\nConfirmation: on file');
  });
});

test('a code of letters and digits is masked or refused wherever it stands near the label', () => {
  const layouts = ['Confirmation: #', 'Confirmation number #', 'conf #', '**Confirmation:** `#`', '> Confirmation: #', 'Confirmation (#)', '# (confirmation)', 'Hotel # is my confirmation', 'Confirmation for Alice — #', 'Confirmation: 12 March 2027, #',
    'Confirmation: AB12CD, #', 'Confirmation: AB12CD\n#', 'Confirmation:\n- #', 'Confirmation: [#](https://air.example/trips)', '| Confirmation (Delta) | # |', '| Hotel | Confirmation |\n|---|---|\n| Alpha | # |', '| Confirmation | Notes |\n|---|---|\n| AB12CD | Confirmation: # |', '| Confirmation | # |\n|---|---|\n| Hotel | Alpha |'];
  let seed = 13389;
  const pick = (from: string) => from[(seed = (seed * 48271) % 2147483647) % from.length]!;
  const readable: string[] = [];
  for (let n = 0; n < 300; n++) {
    // Letters that spell no month, unit or ordinal, so no code here reads as a date or "120mins".
    const code = pick('BCFGJKLQRVXZ') + pick('23456789') + Array.from({ length: 3 + n % 4 }, () => pick('BCFGJKLQRVXZ23456789')).join('');
    for (const written of [code, code.toLowerCase(), [...code].reverse().join('')]) for (const layout of layouts) {
      let shared = '';
      try { shared = makeShareable(layout.replace('#', written)); } catch (error) {
        if ((error as OperationError).code !== 'confirmation_required') throw error;
        shared = (error as OperationError).message;
      }
      if (shared.includes(written)) readable.push(layout.replace('#', written));
    }
  }
  expect(readable).toEqual([]);
});

test('long lines are read in well under a second', () => {
  const start = performance.now();
  for (const text of ['Confirmation ' + '<a '.repeat(20_000), 'Confirmation ' + 'A1-'.repeat(20_000), 'conf'.repeat(20_000), 'Confirmation: ' + ' '.repeat(50_000) + 'x', 'confirmation '.repeat(5_000)]) makeShareable(text, { publishAnyway: true });
  expect(performance.now() - start).toBeLessThan(1_000);
});

describe('gbrain publish', () => {
  const PAGE = '# Trip\n\nConfirmation number: QX7RT2\n\nWe met at the conference.\n';
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'publish-codes-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  async function publish(page: string, name: string, ...flags: string[]): Promise<{ text: string; stderr: string }> {
    writeFileSync(join(dir, 'page.md'), page);
    const stderr: string[] = [];
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const err = spyOn(console, 'error').mockImplementation((line: string) => { stderr.push(line); });
    try { await runPublish([join(dir, 'page.md'), '--out', join(dir, name), ...flags]); } finally { log.mockRestore(); err.mockRestore(); }
    return { text: readFileSync(join(dir, name), 'utf8'), stderr: stderr.join('\n') };
  }
  const unlocked = (html: string) => {
    const value = (key: string) => JSON.parse(html.split(`window.${key} = `)[1]!.split(';\n')[0]!) as string;
    return decryptContent({ version: Number(value('__ENC_V')), iterations: Number(value('__PBKDF2_ITER')), salt: value('__SALT'), iv: value('__IV'), ciphertext: value('__CT') }, 'invented-pass');
  };

  test('HTML, the unlocked password page and --markdown all show the masked code', async () => {
    const shown = [(await publish(PAGE, 'open.html')).text, unlocked((await publish(PAGE, 'locked.html', '--password', 'invented-pass')).text), (await publish(PAGE, 'clean.md', '--markdown')).text];
    for (const text of shown) {
      expect(text).toContain('Confirmation number: on file');
      expect(text).toContain('We met at the conference.');
      expect(text).not.toContain('QX7RT2');
    }
  });

  for (const flags of [[], ['--markdown'], ['--password', 'invented-pass']]) {
    test(`an uncertain line writes nothing with ${flags[0] ?? 'no flag'}, and the approved re-run does`, async () => {
      const page = '# Trip\n\nConfirmation for Alice QX7RT2\n';
      const name = `uncertain${flags[0] ?? ''}.out`;
      const error = await publish(page, name, ...flags).then(() => null, (e: OperationError) => e);
      expect(error?.code).toBe('confirmation_required');
      expect(existsSync(join(dir, name))).toBe(false);
      expect(error?.fix).toMatchObject({ ask_user: true, consent: ['egress'] });
      expect(error?.fix?.argv?.at(-1)).toBe('--publish-anyway');
      expect(JSON.stringify([error?.fix, error?.message])).not.toMatch(/invented-pass|QX7RT2/);
      expect((await publish(page, name, ...flags, '--publish-anyway')).stderr).toContain('line 3 ("Confirmation for Alice …")');
      expect(existsSync(join(dir, name))).toBe(true);
    });
  }

  test('says a line was published only after the copy is written', async () => {
    const page = join(dir, 'page.md');
    writeFileSync(page, 'Confirmation for Alice QX7RT2\n');
    const stderr = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runPublish([page, '--out', page, '--publish-anyway'])).rejects.toThrow('the page itself');
      expect(stderr).not.toHaveBeenCalled();
    } finally { stderr.mockRestore(); }
  });
});
