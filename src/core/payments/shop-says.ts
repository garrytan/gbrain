/**
 * What a shop's page says after the button that pays was pressed. The browser program uses it, so it imports nothing.
 *
 * It is a list of words, for one reason: a refusal taken for a payment, or a payment for a refusal, makes someone pay
 * twice or not at all, that can't be undone, and no model may look at a page that had a card in it. A language that
 * isn't in here says nothing for certain, and then the owner is told that it isn't certain.
 */

/** Per language: thanks or a confirmation, a refusal, and a payment that isn't over yet or waits for something. */
const WORDS: Record<string, [thanks: string, refused: string, waiting: string]> = {
  en: ['thank you|thanks for|<success|(order|payment|purchase|booking)~ (confirmed|completed?|received|accepted|approved|placed|processed)>',
    `<(declined|refused|rejected|denied|failed|failure|unsuccessful(ly)?|error|unfortunately|sorry|invalid|expired|insufficient|retry|try again|went wrong)>|<(was|been) cancell?ed|(order|payment|purchase|transaction) (is )?cancell?ed|(another|different) (card|payment)|(<not|<cannot|<never|<unable|n't)( \\p{L}+){0,2} (success|process|complet|authori[sz]|approv|accept|charg|paid|pay|placed|confirm|possible|go through|gone through|receiv\\p{L}* (your |the |a )?payment)`,
    `pending|processing|be(ing)? processed|<(await|wait)|one moment|in progress|(not|n't) (close|refresh|reload|leave)|<verif(y|ying)>|authenticat|authori[sz](e|ing)>|<approve |redirect|(confirm|review) (the|this|your) |under review|on hold|unpaid|<due>|<pay (now|by|within|with)>|place (your |the )?order`],
  de: ['(vielen|herzlichen|besten) dank|danke (für|schön)|<dankeschön|(bestellung|zahlung|buchung|kauf)~(bestätigt|erhalten|eingegangen|erfolgreich|abgeschlossen|aufgegeben)|erfolgreich (bezahlt|bestellt|abgeschlossen)|bestellbestätigung',
    'abgelehnt|fehlgeschlagen|verweigert|zurückgewiesen|nicht (erfolgreich|autorisiert|akzeptiert|möglich|abgeschlossen|durchgeführt|verarbeitet|belastet|bezahlt|bestätigt|angenommen)|konnten? (leider |~)nicht|leider|ein fehler|<fehler (ist|beim|bei)>|ungültig|abgelaufen|(wurde|ist) (storniert|abgebrochen)|versuchen? sie|versuche es|(andere|neue) (karte|zahlungs)',
    'ausstehend|in bearbeitung|wird (gerade |derzeit )?(verarbeitet|bearbeitet|geprüft)|bitte warten|<moment>|nicht (schließen|neu laden)|<freig(eben|abe)|bestätigen sie|weitergeleitet|zahlungspflichtig|kostenpflichtig|jetzt (kaufen|bezahlen)|<überweis'],
  fr: ["<merci (pour|d'avoir|beaucoup|de (votre|ta) (commande|achat|confiance))|<merci ?([!.,]|$)|(commande|paiement|achat)~(confirmé|reçu|accepté|réussi|effectué|validé|enregistré)",
    "refusée?>|échou|échec|n'(a|ont|est|avons) (pas|pu)>|pas (abouti|été)|impossible|erreur|invalide|expirée?>|(été|est) (annulé|décliné)|réessay|une autre carte|malheureusement",
    "en attente|en cours>|<patient(er|ez)>|veuillez|ne (fermez|quittez|rafraîch)|vérifi|authentifi|redirig|<payer>|passer (la |ma |votre )?commande|<virement"],
  es: ['<gracias>(?! de antemano)|(pedido|pago|compra)~(confirmad|recibid|aprobad|aceptad|realizad|completad|exitos)|<con éxito',
    '<(rechazad|denegad|declinad|fallid|falló|fallado)|fracas|<no (se|fue|ha|han|pudo|podemos|hemos|está)>~(pud|pod|realiz|complet|proces|autoriz|aprob|acept|cobr|pag|éxito)|imposible|<error|inválid|no válid|caducad|vencid[oa]>|(sido|fue|está) cancelad|<int[eé]nt|vuelv[ae] a intentar|otra (tarjeta|forma)|lamentablemente|lo sentimos|insuficiente',
    '<pendiente|en proceso|procesando|<esper[ae]>|<un momento|en curso>|verific|autentic|<autori(ce|zar)|<confirm(a|e|ar) (el|la|tu|su) |no (cierre|actualice)|redirig|<pagar>|realizar (el )?pedido|finalizar (la |el )?(compra|pedido)|transferencia'],
  pt: ['<obrigad[oa]>|(pedido|pagamento|compra)~(confirmad|recebid|aprovad|aceit|realizad|concluíd|efetuad)|<com sucesso',
    '<(recusad|negad[oa]>|rejeitad|falh)|<não (foi|pôde|pode|conseguimos|pudemos|está)>|sem sucesso|<erro>|inválid|expirad|(foi|está) cancelad|tent(e|ar) novamente|outr[oa] (cartão|forma)|infelizmente|insuficiente',
    '<pendente|process(ando|amento)|<aguard|<um momento|em andamento|em análise|verific|autentic|<confirm(e|ar) (o|a|seu|sua) |não (feche|atualize)|redirecion|<pagar>|<finalizar|transferência|<boleto'],
  it: ['<grazie>|(ordine|pagamento|acquisto)~(confermat|ricevut|accettat|approvat|completat|effettuat|riuscit)|<con successo',
    "rifiutat|<negat[oa]>|respint|<fallit|<non (è|riuscit|andat|autorizzat|accettat|valid|completat|possibile|siamo|abbiamo|ha)|impossibile|<errore|scadut|riprova|un'altra carta|purtroppo|(stato|è) annullat|insufficient[ei]",
    "in attesa|in sospeso|in corso>|elaborazione|<attend[ia]|<un momento|verific|autentic|autorizza(re|zione)|<conferm(a|are) (il |la |l'|tuo |ordine)|non chiudere|reindirizz|<paga(re)? (ora|adesso)|<bonifico"],
  nl: ['<bedankt|<dank (je|u|voor)|<dankjewel|(bestelling|betaling|aankoop)~(bevestigd|ontvangen|geslaagd|gelukt|voltooid|geplaatst|geaccepteerd)|<succesvol',
    'geweigerd|mislukt|afgewezen|afgekeurd|<niet (gelukt|geslaagd|succesvol|voltooid|verwerkt|geaccepteerd|goedgekeurd|mogelijk|worden|afgerond|betaald)|helaas|<fout>|ongeldig|verlopen|(is|werd) geannuleerd|<probeer|opnieuw probeer|(andere|nieuwe) (kaart|betaal)',
    'in behandeling|in afwachting|<wordt (nu )?(verwerkt|gecontroleerd)|even geduld|een moment|<wacht(?!woord)|<controleren|verifi|<bevestig (de|je|uw)|niet (sluiten|vernieuwen)|sluit (dit|deze)|doorgestuurd|nu betalen|bestelling plaatsen|overboeking|openstaand'],
  sv: ['<tack (för|så)|^tack[!.]?$|(beställning|betalning|köp|order)\\p{L}*~(bekräftad|mottage|genomför|godkän|slutför|lyckades)',
    '<nekad|avvisad|avböj|misslyck|<inte (genomför|godkän|slutför|behandla|lyckades|gick|kunde|möjlig)|kunde (tyvärr )?inte|gick inte|tyvärr|<fel>|ogiltig|gått ut|<avbr[öu]t|försök igen|annat kort|annan betal',
    '<vänta|behandlas|bearbetas|pågår|ett ögonblick|verifier|<bekräfta (köp|betal|din)|stäng inte|omdirigera|betala nu|slutför köp'],
  da_no: ['<(mange )?takk? (for|skal)|^(mange )?takk?[!.]?$|<(ordre|bestilling|betaling|køb|kjøp)\\p{L}*~(bekræftet|bekreftet|modtaget|mottatt|gennemført|gjennomført|godkendt|godkjent|fullført)',
    'afvist|avvist|avslått|nægtet|mislyk|<(fejlede|feilet)|<ikke (gennemfør|gjennomfør|godkend|godkjen|fullfør|behandle|mulig|kunne|betalt)|(kunne|kan) (desværre |dessverre )?ikke|desværre|dessverre|<(fejl|feil)>|ugyldig|udløbet|utløpt|annulleret|kansellert|prøv (igen|igjen)|(et )?ann?[de]et kort',
    'af?venter|<vent>|behandles|et ø[jy]eblikk?|verifi[cs]er|<bekræft (køb|betal|din)|<bekreft (kjøp|betal|din)|luk ikke|ikke lukk|omdiriger|viderestill|betal n[uå]>'],
  pl: ['dziękuj|(zamówieni|płatnoś|zakup)\\p{L}*~(potwierdz|przyję|otrzyma|zrealizowa|zakończ|zaakceptowa|<uda|pomyśln|złożon|opłacon)|<pomyślnie',
    'odrzucon|odm[oó]w|nieudan|niepowodzen|<nie (powiod|uda|został|może|można|jest)|<błąd|nieprawidłow|nieważn|wygas|anulowan|spróbuj|inn(ą|ej) kart|niestety',
    '<oczek|przetwarza|w trakcie|w toku>|<czeka|<chwil|weryfik|uwierzyteln|<potwierdź|nie zamykaj|przekierow|<zapłać|<kupuję|<przelew'],
  cs_sk: ['děkuj|ďakuj|(objednávk|platb|nákup)\\p{L}*~(potvrzen|přijat|<proběhl|<úspěšn|dokončen|zaplacen|prijat|<prebehl|potvrden)',
    'zamítnut|odmítnut|zamietnut|odmietnut|nezdař|nepodař|<nebyl|neproběhl|neprebehl|neúspěš|neúspeš|selhal|zlyhal|<nelze|<chyb[aěou]>|neplatn|vypršel|(byl|bol)[ao]? zrušen|<zkuste|<skúste|jinou kart|bohužel|bohužiaľ',
    '<če(ká|kej)|<čak|<vyčk|<počk|zpracov|spracov|probíhá|prebieha|<moment>|okamžik|<ověř|<over|<potvrďte|nezavírejte|přesměrov|<zaplatit|<převod'],
  fi: ['<kiitos|<kiitämme|(tilau|maksu|osto)\\p{L}*~(vahvistettu|vastaanotettu|onnistui|hyväksytty|suoritettu|<valmis)',
    '<hylät|<hylkä|epäonnist|<ei (onnistunut|voitu|hyväksytty|ole)|<virhe|vanhentunut|peruutettu|peruttu|yritä|toista korttia|valitettavasti',
    '<odot|käsitel|käsittel|<hetki|<vahvista>|todenn|älä sulje|ohjataan|maksa nyt'],
  tr: ['teşekkür|(sipariş|ödeme)\\p{L}*~(alındı|onaylandı|tamamlandı|başarı(lı|yla))',
    'reddedil|başarısız|onaylanma(dı|mış)|tamamlanama|alınama|gerçekleş(tirileme|me)|yapılama|<hata|geçersiz|süresi (dol|geç)|iptal edildi|(tekrar|yeniden) dene|başka bir kart|maalesef|yetersiz',
    '<bekl[ei]|işleniyor|işlemde|doğrula|<onaylayın|kapatmayın|yönlendiril|<ödeme yap|<havale'],
  ru_uk: ['спасибо|благодар|дякуємо|(заказ|оплат|плат[еёі]ж|замовлен)\\p{L}*~(подтвержд[её]н|принят|получен|<прош[её]?л|<успешн|оформлен|оплачен|прийнят|підтверджен|отриман|<успішн)',
    'отклон|отказ|<не (удал|прош|был|оплач|подтвержд|принят|выполн|уда[её]тся|может|вдал|пройш)|неудач|неуспешн|неуспішн|ошибк|недействит|ист[её]к|отмен[её]н|попробуйте|повторите|друг(ую|ой) карт|к сожалению|недостаточно|відхил|помилк|скасован|спробуйте|на жаль',
    'ожида|обрабатыва|в обработке|подождите|провер[ья]|подтвердите|не закрывайте|перенаправ|<оплатить|очіку|обробля|зачекайте|перевір|підтвердіть|<сплатити'],
  ja: ['ありがとうござい|(注文|支払い?|決済|購入)~(完了|受け付け|承りました|確定しました)',
    '失敗|拒否|承認され(ませ|な)|できません|エラー|無効|期限切れ|キャンセルされ|もう一度(お試し|やり直)|別の(カード|お?支払)|ご利用いただけ|残念|申し訳',
    '処理中|お待ち|保留|確認中|認証|閉じないで|リダイレクト|移動します|注文を確定(?!しま)|支払う|振込|未払'],
  zh: ['感谢|感謝|谢谢|謝謝|(支付|付款|订单|訂單|下单|购买|購買|交易)~(成功|完成|已确认|已確認|已提交|已收到)',
    '失败|失敗|拒绝|拒絕|未成功|不成功|未完成|未能|无法|無法|不能|错误|錯誤|无效|無效|过期|過期|已取消|重试|重試|再试|再試|(其他|另一)[^\\n]{0,2}(卡|支付|付款)|抱歉|遗憾|遺憾|不足',
    '处理中|處理中|待(支付|付款|处理|處理|确认|確認)|等待|[请請]稍|稍[候等]|验证|驗證|[请請]勿|跳转|跳轉|提交(订单|訂單)|立即(支付|付款)|[确確][认認](支付|付款)|[转轉][账帳]'],
  ko: ['감사합니다|(결제|주문|구매)~(완료|성공|확인되었|접수)',
    '실패|거절|거부|승인되지|되지 않|할 수 없|못했|오류|유효하지|만료|취소되|다시 시도|다른 카드|죄송|부족',
    '대기|처리 ?중|진행 ?중|기다려|잠시만|인증|닫지 마|이동합니다|결제하기|주문하기|입금'],
};
/** In the list, `<` and `>` are the ends of a word in any alphabet, and `~` is a little of the same sentence. */
const either = (index: 0 | 1 | 2): RegExp => new RegExp(Object.values(WORDS).map(row => row[index]).join('|').replace(/\u0131/g, 'i').replace(/[<>~]/g, sign => sign === '<' ? '(?<!\\p{L})' : sign === '>' ? '(?!\\p{L})' : '[^.!?。\\n]{0,40}'), 'mu');
const THANKS = either(0), REFUSED = either(1), WAITING = either(2);

const plain = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/i\u0307|\u0131/g, 'i'); // in Turkish capitals
/** A line without its numbers, so that a countdown or a cart that grew is still the same line. */
export const lineKey = (line: string): string => { const words = plain(line).replace(/\p{Nd}+/gu, '').trim(); return /\p{L}/u.test(words) ? words : line; };

/** What the lines say. A refusal counts before everything else, and "please wait" before thanks. */
export function verdict(lines: string[]): 'refused' | 'waiting' | 'thanks' | null {
  const text = plain(lines.join('\n'));
  return REFUSED.test(text) ? 'refused' : WAITING.test(text) ? 'waiting' : THANKS.test(text) ? 'thanks' : null;
}

/**
 * The part of these lines that matters most, for the owner to read. Null when there is nothing, or when more of the
 * card number may stand in it than its last four digits.
 */
export function forOwner(lines: string[], number: string, cvc: string): string | null {
  const text = lines.join('\n').normalize('NFKC'), digits = text.replace(/\D/g, '');
  for (let at = 0; at + 5 <= number.length; at++) if (digits.includes(number.slice(at, at + 5))) return null;
  const from = Math.max(0, lines.findIndex(line => verdict([line]) !== null) - 1);
  return lines.slice(from).join('\n').normalize('NFKC').replace(new RegExp(`(?<!\\d)${cvc}(?!\\d)`, 'g'), '•'.repeat(cvc.length)).slice(0, 600).trim() || null;
}
