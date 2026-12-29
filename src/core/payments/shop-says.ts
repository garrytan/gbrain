/**
 * What a shop's page says after the button that pays was pressed. The browser program uses it, so it imports nothing.
 *
 * It is a list of words, for one reason: a refusal taken for a payment, or a payment for a refusal, makes someone pay
 * twice or not at all, that can't be undone, and no model may look at a page that had a card in it. It judges each
 * sentence for itself, and one doubtful sentence about the payment is enough for "not certain". So is a language that
 * isn't in here.
 */

interface Words {
  /** A whole thank-you for an order. "Thank you for your patience" is none. */
  thanks: string;
  /** The payment, and the order. */
  pay: string; order: string;
  /** What has happened to them when all is well. */
  done: string;
  /** Soon after `not`: that it didn't happen. */
  happen: string; not: string;
  /** That it went wrong, when the sentence is about the payment or the order. `refused` says it without that, and so does a `status` that stands alone. */
  failed: string; refused: string; status: string;
  /** It isn't over yet. `doubt` says so only about the payment. */
  waiting: string; doubt: string;
  /** What stands around a payment, such as the method. That one was accepted isn't a payment yet. */
  around: string;
  /** What only might happen, as in "If your card is declined", and what nobody has to do, as in "Do not place another order". */
  maybe: string; needless: string;
}
/** `<` and `>` are the ends of a word in any alphabet, and `~` is a little of the same sentence. */
const LANGUAGES: Record<string, Words> = {
  en: {
    thanks: "<(thank you|thanks)>(?!.{0,40}<(for|in advance|while)>)|<(thank you|thanks)( (so|very) much)? for (your |the |this |placing |making )*(recent |online |new )?(order(ing)?|purchase|payment|booking|reservation|donation)>|^success(ful)?$",
    pay: '<(payment|card|transaction|debit|charged?|paid|pay|bank)>', order: '<(order|purchase|booking|reservation|donation)>',
    done: '<(confirmed|completed?|received|accepted|approved|placed|processed|paid|succeeded|authori[sz]ed|captured|success(ful|fully)?|gone through|went through|charged)>',
    happen: '<(process|complet|confirm|receiv|accept|approv|placed?|placing|paid|succe|authori[sz]|captur|creat|submitted|charg|debit|settle|tak(e|en)>|made|make|(go|gone|going|went) through|finali[sz])', not: "<(not|cannot|never|unable|no|nothing)>|n't>",
    failed: '<(failed|failure|fails|unsuccessful(ly)?|errors?|invalid|expired|insufficient|incomplete|exceeded|wrong|voided|reversed|cancell?ed)>|<(did|does|do)(n\'t| not) (work|support)|<(is|are|was)(n\'t| not) working|(n\'t|<not) supported',
    refused: "<(declined|refused|rejected|denied)>|<(try|retry) again>|<(use|try|enter|choose|select|with) (another|a different) (\\p{L}+ )?(card|payment|bank)|<error (while |when )?(processing|placing|completing|with) (the |your )?(\\p{L}+ )?(payment|order|purchase|transaction|card)|went wrong|<(insufficient|not enough|lack of) (available )?(funds|money|balance|credit)>|<no money (was|has been) (taken|charged)|(<not|n't) (yet )?received (your |the |any )?(money|funds)|<authori[sz]ation (has |was )?(failed|not)>|<(failed|unable) to (collect|capture|transfer|withdraw) |<funds .{0,40}(failed|(<not|n't) (yet )?(been |be )?(received|collected|captured|taken|transferred))|<error (has )?occurr?ed|<payment (is )?not possible|<do not honou?r",
    status: 'failed|cancell?ed|voided|reversed|refunded|not (approved|completed|paid|authori[sz]ed|successful|confirmed|processed|received)',
    waiting: "<(pending|processing|await\\p{L}*|wait|waiting|redirect\\p{L}*|unpaid|outstanding|owed?|approve|verify|verifying|verification|incomplete|retry|submitted)>|<(payment|transaction) status:? received|<requires? (action|capture|confirmation|payment|authenti)|being processed|one moment|<moment>|in progress|<(not|don't) (close|refresh|reload|leave|press)|authenticat|<authori[sz](e|ing)>|<confirm (the|this|your)>|<(review|complete|finish|submit|make|finali[sz]e|place) (the |this |your |a |my )?(order|payment|purchase|booking|transaction|transfer)>|(under|in) (review|consideration)|on hold|<(amount|balance|payment|is) due>|<due (on|by|now|today|date|in|upon)>|<(cash|payment|payable|collect) on delivery|<payable (at|upon|when)>|<pay (now|by|within|with|at|in|on|via|upon|later|cash|the|your)>|one (more|last) step|almost (there|done)|<(action|payment|steps?) (is |are )?(still )?(required|needed)|not yet",
    doubt: "<\\p{L}+'ll>|<(after|as soon as|returned|cancell?\\p{L}*|will|must|should|need|needs|needed|requires?|required|until|once|if|when|unless|shortly|soon|still|yet|action|please|being|to be|can|may|might|could|would|sorry|unfortunately|problem|issue|stopped|blocked|refund|refunded|hold|held|check|checking|reviewed|reviewing|investigat\\p{L}*|delayed|attempt|attempted|requested|remaining|without|but|only|subject to|partial|partially|timed out|timeout|aborted|abandoned|missing)>",
    maybe: "<(if|in case|should (you|your|there|the))>.*|<(will not|won't)>.*|^.*<until>.*",
    needless: "<(needn't|need|needed|another|again|twice|(do not|don't) (place|make|pay|submit|confirm))>|<can (?!not)|<(chang|modif)|(not|n't) be cancell?ed",
    around: '<(method|details|info|information|request|type|number|credit|debit|gift|total|ending|amount|date)>',
  },
  de: {
    thanks: '<(danke|dank|dankeschön)>(?!.{0,40}<(für|voor|im voraus|dass)>)|<(danke|dank|dankeschön)( schön| sehr| vielmals)? für (ihre|ihren|deine|deinen|eure|euren|die|den) (\\p{L}+ )?(bestellung|einkauf|kauf|zahlung|buchung|reservierung|spende|auftrag)>',
    pay: 'zahlung|<zahl(en|e|t)>|bezahl|<karten?>|kreditkarte|transaktion|abbuchung|abgebucht|belast|<bank>|überweis|lastschrift|<betrag>', order: 'bestellung|buchung|<kauf>|einkauf|reservierung',
    done: 'bestätigt|erhalten|eingegangen|erfolgreich|abgeschlossen|aufgegeben|akzeptiert|autorisiert|genehmigt|verbucht|<bezahlt',
    happen: 'verarbeite|durchgeführt|durchführ|abgeschlossen|abschließ|bestätig|erhalten|eingegangen|erfolg|aufgegeben|akzeptier|autorisier|genehmig|verbuch|belaste|abgebucht|abbuch|angenommen|ausgeführt|ausführ|abgewickelt|geklappt|funktioniert|unterstützt|<bezahlt', not: '<(nicht|keine?|keinen|nie|nichts)>|<un(bestätigt|bezahlt)',
    failed: 'fehlgeschlagen|gescheitert|ungültig|abgelaufen|storniert|widerrufen|abgebrochen|unzureichend|unvollständig|erfolglos|missglückt|überschritten|<fehler (ist|beim|bei)>|^fehler$',
    refused: 'abgelehnt|verweigert|zurückgewiesen|<versuch(en|e) (sie )?es (\\p{L}+ )?(erneut|noch|später|wieder)|<(nutzen|nutze|verwenden|verwende|wählen|wähle|versuchen|versuche|mit)>~(andere|anderen|neue|neuen) (karte|zahlung)|<ein fehler|<fehler (ist )?aufgetreten|zahlung (ist )?(leider )?nicht möglich',
    status: 'storniert|gescheitert|abgebrochen|erstattet|nicht (bestätigt|bezahlt|erfolgreich|abgeschlossen|autorisiert|genehmigt|erhalten)',
    waiting: 'ausstehend|steh(t|en) (noch )?aus|<offen(en|e)?>|fällig|<unbezahlt|in bearbeitung|wird (gerade |derzeit |noch )?(verarbeitet|bearbeitet|geprüft)|warten>|<wartet>|<moment>|nicht (schließen|neu laden|verlassen)|<(über)?prüf(en|ung|t)>|<freig(eben|abe)|<bestätig(en|e) |weitergeleitet|zahlungspflichtig|kostenpflichtig|jetzt (kaufen|bezahlen)|<überweis(en|e|ung)>|<bezahlen sie|<zahlen sie|noch ein schritt|fast (geschafft|fertig)',
    doubt: '<(nach|nachdem|wird|werden|muss|müssen|soll|sollte|sobald|sofern|falls|wenn|bis|noch|bitte|kann|können|konnte|konnten|erst|leider|problem|probleme|demnächst|bald|zu|versuch|nötig|erforderlich|benötigt|benötigen|ohne|aber|nur|teilweise)>|in kürze|gesperrt|blockiert|gestoppt|angehalten|erstatt|storn',
    maybe: '<(wenn|falls|sollte|sollten|bei (fragen|problemen|fehlern))>.*',
    needless: '<(ge)?änder|nicht (mehr )?storniert|<(nötig|notwendig|erforderlich|brauchen|müssen|erneut|nochmals|noch einmal|zweimal)>|<bitte~nicht|<(kann|können)>(?!.*<(nicht|keine?)>)',
    around: 'anfrage|daten>|<zahlungsart|methode',
  },
  fr: {
    thanks: "<merci>(?!.{0,40}<(pour|de|d'|à|par avance))|<merci( beaucoup| bien)? (pour|de) (votre|ta|ton|cet|cette) (\\p{L}+ )?(commande|achat|paiement|réservation|don)>|<merci d'avoir (commandé|acheté|réservé)>",
    pay: 'paiement|<pay(er|é|ée|ez)>|<cartes?>|transaction|<débit|<banque|<bancaire|virement|<prélèvement|<règlement', order: '<(commande|achat|réservation)>',
    done: '<(confirmé|reçu|accepté|réussi|effectué|validé|enregistré|approuvé|autorisé|payé)e?>|<succès>|<abouti>',
    happen: 'confirm|<reç|accept|réussi|effectu|valid|enregistr|approuv|autoris|succès|abouti|<trait|finalis|débit|encaiss|<payée?>|<passé|fonctionn|prise en charge', not: "<(ne|non|pas|aucune?|jamais|rien)>|<n'",
    failed: '<échou|<échec|<erreur|invalide|expirée?>|incomplet|<annulée?>|insuffisan|<dépassée?>',
    refused: "<(refusé|décliné|rejeté)e?s?>|<réessay|<(utilis|essay|choisi)\\p{L}*~autre (carte|moyen)|<erreur (est|s'est) |s'est produite|impossible de (trait|valid|effectu|débit|finalis)|paiement (est )?impossible",
    status: 'annulée?|échoué|non (confirmé|payé|reçu|accepté|validé|autorisé|abouti)e?',
    waiting: "en attente|en cours|<patient(er|ez)>|<veuillez (patienter|confirmer|valider|régler|payer|effectuer|finaliser)|<ne (fermez|quittez|rafraîch|rechargez)|<vérifi|authentifi|redirig|<(payer|payez|régler|réglez|confirmer|confirmez|valider|validez|finaliser|finalisez)>|passer (la |ma |votre )?commande|<virement|à (payer|régler|effectuer|venir)|<impayé|presque (fini|terminé)|dernière étape|sous réserve|suspen",
    doubt: "<(sera|seront|doit|doivent|devez|faut|si|dès|quand|lorsque|jusqu|avant|après|bientôt|encore|toujours|veuillez|être|peut|peuvent|pouvez|pu|malheureusement|désolé|désolés|problème|tentative|nécessaire|requise?|sans|mais|partiellement)>|<manqu|bloqué|rembours|<merci de ",
    maybe: "<(si|s'il)>.*|<en cas d.*",
    needless: 'modifi|<pas être annulée?>|<(nécessaire|besoin|inutile|nouveau|nouvelle|deux fois|autre)>|<veuillez ne|<(peut|peuvent|pouvez)>(?!.*<pas>)',
    around: '<(demande|moyen|mode|coordonnées|informations|détails?|bancaire|crédit)>',
  },
  es: {
    thanks: '<gracias>(?!.{0,40}<(por|de antemano)>)|<(muchas )?gracias por (tu|su|la|el|esta|este|vuestra|vuestro|realizar tu|realizar su) (\\p{L}+ )?(compra|pedido|pago|reserva|donación)>',
    pay: '<pagos?>|<pag(ar|ue|ado|ada|ó)>|<tarjeta|transacci|<cargo|<cobr|<banco>|<bancari|transferencia|<débito', order: '<(pedido|compra|orden|reserva)>',
    done: '<(confirmad|recibid|aprobad|aceptad|realizad|completad|autorizad|procesad|efectuad)[oa]>|<exitos|con éxito|<pagad[oa]>',
    happen: 'confirm|<recib|aprob|<acept|<realiz|complet|éxito|exitos|autoriz|<proces|efectu|<pagad|<cobr|<cargad|tramit|finaliz|funcion|<admit', not: '<(no|nunca|ningún|ninguna|tampoco)>',
    failed: '<fall(ó|id[oa]|ado)>|<error>|<inválid|<no válid|caducad|vencid[oa]>|<(cancelad|anulad|revertid)[oa]>|insuficiente|<incomplet|<impagad|<(excedid|superad)[oa]>',
    refused: '<(rechazad|denegad|declinad)[oa]>|<(vuelv[ae]|vuelvas?) a intentar|<int[eé]nt(a|e|alo|elo|arlo) (de nuevo|otra vez|nuevamente|más tarde)|<(us|prueb|prob|utili[cz]|intent)\\p{L}*~otra (tarjeta|forma)|<(ha ocurrido|se ha producido|se produjo|hubo|ocurrió) un error|<error al |<imposible (procesar|completar|realizar)',
    status: '(cancelad|anulad|fallid)[oa]|no (confirmad|pagad|recibid|aprobad|autorizad|completad)[oa]',
    waiting: '<pendiente|en proceso|<procesando|<esper(a|e|ando|amos)>|<un momento|en curso|<verific|autentic|<autori(ce|za|zar|zación)>|<confirm(a|e|ar) |<revis(ando|ión)>|<revis(a|e) |<no (cierre|cierres|actualice|recargue)|redirig|<pagar>|<pag(a|ue) |<realizar (el |tu |su )?(pedido|pago)|<finali(zar|za|ce)>|<complet(a|e|ar) (el|la|tu|su)|transferencia|<por (pagar|confirmar)|<debes?>|<falta|último paso|<retenid|<impagad',
    doubt: '<(debe|debes|deberá|hay que|requiere|si|cuando|después|tras|una vez|hasta|pronto|aún|todavía|en breve|por favor|puede|puedes|podido|pudo|lamentablemente|lo sentimos|problema|intento|sin|pero|solo|parcialmente)>|<\\p{L}+(ará|erá|irá)n?>|<necesit|bloquead|detenid|reembols',
    maybe: '<(si|en caso)>.*',
    needless: 'modific|<no puede ser cancelad|<necesari|<necesit|<hace falta|<(otro|otra|dos veces|nuevamente)>|<no (realice|realices|haga|hagas|pague|pagues|confirme|confirmes)>|<pued(e|en|es)>(?<!<no pued(e|en|es))',
    around: '<(solicitud|método|datos|forma|detalles|crédito|débito|bancaria)>',
  },
  pt: {
    thanks: '<obrigad[oa]>(?!.{0,40}<(por|pela|pelo|desde)>)|<obrigad[oa] (por|pela|pelo) ((a|o|sua|seu|tua|teu|esta|este|fazer) )*(\\p{L}+ )?(compra|pedido|pagamento|reserva|encomenda|doação)>',
    pay: 'pagamento|<pag(ar|o|a|ue|ou)>|<cartão|transação|<cobran|<cobrad|<débito|<banco>|<bancári|transferência|<boleto|<pix>', order: '<(pedido|compra|encomenda|reserva)>',
    done: '<(confirmad|recebid|aprovad|aceit|realizad|concluíd|efetuad|autorizad|processad|finalizad)[oa]>|com sucesso|<pag[oa]>',
    happen: 'confirm|<receb|aprov|<aceit|<realiz|conclu|efetu|efetiv|sucesso|autoriz|<process|<pag[oa]>|finaliz|<cobr|<debit|complet|funcion|<suportad', not: '<(não|nao|nunca|nenhum|nenhuma)>',
    failed: '<falh(a|ou|ado)>|<erro>|inválid|expirad|<(cancelad|estornad)[oa]>|insuficiente|<incomplet|<excedid[oa]>',
    refused: '<(recusad|negad|rejeitad)[oa]>|<tent(e|ar|a) (novamente|de novo|mais tarde)|<(us|tent|utiliz|escolh)\\p{L}*~outr[oa] (cartão|forma)|<(ocorreu|houve) um erro|<erro (ao|no pagamento)|<impossível (processar|concluir)',
    status: '(cancelad|estornad)[oa]|falhou|não (confirmad|pag|recebid|aprovad|autorizad|concluíd)[oa]',
    waiting: '<pendente|<processando|<processamento|<aguard|<esper(e|ando)>|<um momento|em andamento|em análise|<analis|<verific|autentic|<confirm(e|ar) |<não (feche|atualize|recarregue)|redirecion|<(pagar|pague)>|<(finaliz|conclu)(e|a|ar|ir)>|transferência|<boleto|<pix>|<falta|em aberto|última etapa|<retid',
    doubt: '<(deve|deverá|devem|precisa|precisam|precisamos|requer|necessário|necessária|se|quando|após|depois|assim que|até|em breve|logo|ainda|por favor|pode|podem|infelizmente|desculpe|lamentamos|problema|tentativa|sem|mas|parcialmente)>|<\\p{L}+(ará|erá|irá|arão)>|bloquead|reembols',
    maybe: '^se>.*|, ?se>.*|<(caso|em caso)>.*',
    needless: '<alter(a|á)|<(não|no) p(o|ue)de ser cancelad|<necessári|<precisa|<(outro|outra|duas vezes)>|<não (faça|realize|pague|confirme)>|<podem?>(?<!<não podem?)',
    around: '<(solicitação|método|dados|forma|detalhes|crédito|débito)>',
  },
  it: {
    thanks: "<grazie>(?!.{0,40}<(per|in anticipo|di)>)|<grazie( mille)? (per il|per la|per l'|per aver) ?((tuo|suo|vostro|tua|sua|vostra) )?(\\p{L}+ )?(ordine|acquisto|pagamento|prenotazione|donazione|ordinato|acquistato)>",
    pay: 'pagament|<pag(are|ato|ata)>|<carta>|transazion|addebit|<banca>|<bancari|<bonifico', order: '<(ordine|acquisto|prenotazione)>',
    done: '<(confermat|ricevut|accettat|approvat|completat|effettuat|riuscit|autorizzat|pagat|elaborat)[oa]>|con successo|<a buon fine',
    happen: 'conferm|<ricev|accett|approv|complet|effettu|riuscit|successo|autorizz|<pagat|buon fine|<elabor|<process|addebit|<conclus|funzion|supportat', not: "<(non|nessun|nessuna|mai)>",
    failed: '<fallit|<errore|scadut|<(annullat|stornat)[oa]>|insufficient[ei]|<incomplet|<non valid|<superat[oa]>',
    refused: "rifiutat|<negat[oa]>|<respint|<riprov|<(us|prov|utilizz|scegl)\\p{L}*~altr[oa] (carta|metodo)|<(si è verificato|c'è stato) un errore|<errore (durante|nel pagamento)|<impossibile (elaborare|completare|processare|autorizzare|effettuare)|pagamento (è )?(impossibile|non possibile)",
    status: '(annullat|stornat|fallit)[oa]|non (confermat|pagat|ricevut|approvat|autorizzat|completat)[oa]',
    waiting: "in attesa|in sospeso|in corso|<elaborazione|<attend|<aspett|<un momento|<verific|autentic|<autorizza(re|zione)?>|<conferm(a|are|i) (il |la |l'|tuo |ordine|pagamento)|<non (chiudere|aggiornare|ricaricare)|reindirizz|<paga(re)? |<bonifico|<da (effettuare|pagare|confermare|completare|saldare)|in (esame|revisione)|<manca|ultimo passo|<(effettua|completa|concludi) ",
    doubt: '<(sarà|saranno|verrà|verranno|deve|devi|dovrà|bisogna|serve|occorre|richiede|se|quando|dopo|una volta|fino|finché|appena|presto|ancora|a breve|per favore|può|puoi|purtroppo|spiacenti|problema|tentativo|senza|ma|parzialmente)>|bloccat|rimbors',
    maybe: '<(se|in caso)>.*',
    needless: 'modific|<non può essere annullat|<necessari|<(bisogno|serve|occorre|altro|altra|due volte)>|<(può|puoi|possono)>(?<!<non (può|puoi|possono))',
    around: '<(richiesta|metodo|dati|dettagli|credito)>',
  },
  nl: {
    thanks: '<(bedankt|dank (je|u)( wel)?|dankjewel|dankuwel|hartelijk dank)>(?!.{0,40}<(voor|alvast)>)|<(bedankt|dank (je|u)( wel)?|dankjewel|dankuwel|hartelijk dank) voor (je|uw|de|jouw|deze) (\\p{L}+ )?(bestelling|aankoop|betaling|boeking|reservering|donatie)>',
    pay: 'betaling|betaal|betalen|<kaart>|bankpas|betaalpas|creditcard|transactie|afschrijving|afgeschreven|<bank>|overboeking|<ideal>', order: 'bestelling|aankoop|<order>|boeking|reservering',
    done: '<(bevestigd|ontvangen|geslaagd|gelukt|voltooid|geplaatst|geaccepteerd|goedgekeurd|succesvol|betaald|verwerkt|afgerond)>',
    happen: 'bevestig|ontvang|slaagd|gelukt|<lukt|voltooi|geplaatst|geaccepteerd|goedgekeurd|succes|<betaald|verwerk|afgerond|afrond|afgeschreven|uitgevoerd|gewerkt|<werkt|ondersteund', not: '<(niet|geen|nooit|niets)>|<on(betaald|bevestigd)',
    failed: 'mislukt|<fout>|ongeldig|verlopen|geannuleerd|teruggedraaid|onvoldoende|onvolledig|overschreden',
    refused: 'geweigerd|afgewezen|afgekeurd|<probeer (het )?(later |dan )?(opnieuw|nogmaals|nog)|opnieuw (te )?prober|<(gebruik|kies|probeer|met)>~(andere|nieuwe) (kaart|betaal)|<fout opgetreden|<er is iets mis|<er ging iets (mis|fout)|betaling (is )?niet mogelijk',
    status: 'geannuleerd|mislukt|niet (bevestigd|betaald|ontvangen|goedgekeurd|voltooid|gelukt)',
    waiting: 'in behandeling|in afwachting|<wordt (nu |nog )?(verwerkt|gecontroleerd|behandeld)|even geduld|een moment|<wacht(en|t)?>|<controle|<verifi|<bevestig (de|je|uw)|niet (sluiten|vernieuwen)|<sluit (dit|deze)|doorgestuurd|nu betalen|bestelling plaatsen|overboeking|openstaand|<staat (nog )?open|<onderzoek|<te (betalen|voldoen)|<betaal |laatste stap|bijna klaar|<(voltooi|rond) (de|je|uw)|<onbetaald',
    doubt: '<(wordt|worden|zal|zullen|moet|moeten|dient|als|zodra|wanneer|na|nadat|totdat|tot|binnenkort|nog|straks|alsjeblieft|alstublieft|graag|kan|kunt|kunnen|kon|helaas|sorry|probleem|poging|nodig|vereist|zonder|maar|deels|gedeeltelijk)>|geblokkeerd|gestopt|terugbeta',
    maybe: '<(als|indien|mocht)>.*',
    needless: 'wijzig|<niet (meer )?(worden )?geannuleerd|<(hoef|hoeft|nodig|nogmaals|nog een|twee keer)>|<(kan|kunt|kunnen)>(?!.*<(niet|geen)>)',
    around: '<verzoek|gegevens|methode|wijze>',
  },
  ja: {
    thanks: '(注文|購入|買い?上げ|支払い?|予約)[^、。]{0,12}ありがとうございま|^(どうも|誠に)?ありがとうございま(す|した)$',
    pay: '決済|支払|カード|入金|請求|引き?落とし|銀行|振り?込|代金|取引', order: '注文|購入|予約',
    done: '完了|受け?付けました|受け?付けいたしました|承りました|確定(いた)?しました|成功|承認され(まし|て)|確認(でき|され|いたし)ました|済み',
    happen: '(?!)', not: 'ません|ない|なかった|未|できず|不可',
    failed: '失敗|エラー|無効|期限切れ|キャンセル(され|済)|取り消され|不足|中止',
    refused: '拒否|(完了|成功|確定|承認|処理|決済|支払い?|確認|入金)[^、。後利変]{0,6}(ません|ない|なかった|できず)|未(完了|承認|確定|決済)|(もう一度|再度)お?(試し|やり直)|別の(カード|お?支払)[^、。]{0,6}(試し|利用ください|使用|選択)|カード[^、。]{0,3}(ご)?利用(いただけ|でき)ません|カード[^、。]{0,6}対応していません',
    status: '失敗|キャンセル済み?|未承認|未確定',
    waiting: '処理中|待ち|保留|確認中|審査|検討|認証|閉じないで|リダイレクト|移動します|注文を確定(?!しま|いたしま)|支払う|振り?込|未払|未入金|(決済|支払い?|注文|購入)を完了(?!しま|いたしま)|手続き中',
    doubt: 'ください|必要|まで|次第|場合|まだ|後ほど|まもなく|予定|申し訳|残念|問題|停止|返金|依頼|すると|たら|れば|中です|後に|後、|後は',
    maybe: '^.*(場合|際は).*',
    needless: '変更|必要|不要',
    around: '方法|情報|申請|クレジット',
  },
  zh: {
    thanks: '(感谢|感謝|谢谢|謝謝)[^，。]{0,6}(订购|訂購|购买|購買|下单|下單|付款|支付|订单|訂單|预订|預訂)|^(非常|多)?(感谢|感謝|谢谢|謝謝)(您|你|大家)?$',
    pay: '支付|付款|银行|銀行|交易|扣款|刷卡|信用卡|的卡|[转轉][账帳]', order: '订单|訂單|下单|下單|购买|購買|预订|預訂',
    done: '成功|完成|已(确认|確認|收到|付款|支付|接受|批准)',
    happen: '成功|完成|确认|確認|通过|通過|收到|处理|處理|扣款|批准|接受', not: '不|未|没|沒|无|無',
    failed: '失败|失敗|错误|錯誤|无效|無效|过期|過期|[已被]取消|不足|异常|異常|中止',
    refused: '拒绝|拒絕|(未|没有?|沒有?|不|未能|无法|無法|不能)(成功|完成|通过|通過|支付|付款|处理|處理|扣款)|[重再][试試]|[换換用][^，。]{0,4}(其他|另一)[^，。]{0,3}(卡|支付|付款)|(卡|支付|付款)[^，。]{0,4}不支持|不支持[^，。]{0,4}(卡|支付|付款)',
    status: '失败|失敗|已取消|未(支付|付款|确认|確認)',
    waiting: '[处處]理中|待(支付|付款|处理|處理|确认|確認|审|審)|等待|[请請]稍|稍[候等]|[验驗][证證]|[请請]勿|跳[转轉]|提交(订单|訂單)|立即(支付|付款)|(^|[请請])[确確][认認](支付|付款|订单|訂單)|[转轉][账帳]|[审審](核|查)|未(支付|付款)',
    doubt: '[请請需将將会會尚还還待]|[后後]|即[将將]|可能|抱歉|[遗遺]憾|[问問][题題]|[冻凍][结結]|退款|正?在',
    maybe: '(如果|如有|若|如需|如遇).*',
    needless: '更改|修改|需|[重][复複]|[请請](勿|不要)|可以',
    around: '方式|信息|資訊|[请請]求|信用卡',
  },
  ko: {
    thanks: '(주문|구매|결제|예약)[^,.]{0,14}감사(합|드립)니다|^(대단히 |정말 )?감사(합|드립)니다$',
    pay: '결제|카드|은행|입금|이체|청구|승인|거래|대금', order: '주문|구매|예약',
    done: '완료|성공|확인되었|접수되|접수했|접수하였|승인되었',
    happen: '완료|성공|확인|접수|승인|처리', not: '않|못|없|미(완료|결제|납|승인)|<안 |불가',
    failed: '실패|오류|만료|취소되|부족|유효하지|중단',
    refused: '거절|거부|(완료|승인|처리|결제|확인|성공)[^,. ]{0,3} ?(되지|하지) ?(않|못)|(완료|승인|처리|결제)[^,. ]{0,2} ?(할|될) 수 없|미(완료|승인)|(완료|승인|처리|결제)[^,. ]{0,2} 안 |다시 시도|(다른|새) (카드|결제)[^,.]{0,10}(사용|이용|시도|선택)|카드[^,.]{0,8}지원(하지|되지) ?않',
    status: '실패|취소됨|미승인|미결제',
    waiting: '대기|(처리|진행|확인) ?중|기다려|잠시만|인증|닫지 마|이동합니다|결제하기|주문하기|입금|보류|검토|심사|미납|미결제',
    doubt: '주세요|하세요|필요|까지|아직|곧|후|예정|될 것|됩니다|하면|되면|죄송|유감|문제|차단|환불|요청|중입니다|하고 있',
    maybe: '^.*(경우|으면|다면).*',
    needless: '변경|필요|마세요|않으셔도',
    around: '방법|정보|수단|신용',
  },
};
const ENDS: Record<string, string> = { '<': '(?<!\\p{L})', '>': '(?!\\p{L})', '~': '.{0,40}' };
// Only the lists in this file come in here.
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
const compile = (words: string, flags = 'u'): RegExp => new RegExp(words.replace(/(?<!\?)<|(?<!\?<[a-z]+)>|~/g, sign => ENDS[sign]!), flags);
/** Money, where only its absence is told: "We couldn't take the money". */
const MONEYS = '<money>(?!.back)|<funds>(?! to return)|<geld>(?!.(zurück|terug))|<(argent|dinero|dinheiro|denaro|transfer)>', MONEY = compile(MONEYS);
const KNOWN = Object.values(LANGUAGES).map(words => ({ ...Object.fromEntries(Object.entries(words).map(([name, value]) => [name, compile(value)])) as Record<keyof Words, RegExp>,
  /** "Your payment has failed, look in your email" is about the payment. */
  direct: compile(`(${words.pay}|${MONEYS})( \\p{L}+)? ?(${words.failed})`),
  /** "Order failed, we sent you an email" */
  broke: compile(`(${words.order}) ?(${words.failed})`),
  /** For example "Not approved" and nothing else. */
  alone: compile(`^(${words.status})$`), undone: compile(`(${words.not})\\p{L}{0,6}( [\\p{L}']+){0,3} ?(${words.happen})`), later: compile(`(${words.doubt}).{0,30}(${words.done})`),
  noun: compile(`${words.pay}|${words.order}`), wrong: compile(`(${words.order}).{0,20}(${words.failed})|(${MONEYS}).{0,30}(${words.failed})|(${words.failed}).{0,30}(${MONEYS})`), confirmed: compile(`(${words.pay}|${words.order}).{0,40}(${words.done})|(?!<complete>)(${words.done}) .{0,20}(${words.pay}|${words.order})`) }));

/** The payment in some more languages. What is said about it there isn't understood here. */
const PAYMENT_ELSEWHERE = compile('płatno|<kart[ayęou]>|platb|betalning|<kort(et)?>|maksu|kortti|ödeme|<kart(ınız)?>|оплат|плат[её]ж|платіж|<карт|πληρωμ|κάρτα|<plăt|<plata>|fizetés|kártya|plaćanj|plačil|плаћањ|الدفع|البطاقة|תשלום|כרטיס|ชำระ|บัตร|thanh toán|<thẻ>|pembayaran|<kartu>|भुगतान|पेमेंट');
/** In "Status: Failed", the second word is a sentence of its own. */
const STATUS = /^([^:]{0,20}?)(?:status|statut|état|estado|stato|状[态態況]|狀態|ステータス|상태) ?: ?(.+)$/u;
/** Something went wrong, and only the rest of the page tells whether that was the payment or a map beside the order. */
const ERROR = /went wrong|err(?:or|eur|o)|fehler|fout|エラー|[错錯][误誤]|오류/;
/** What can fail on the page of an order that is paid. */
const SOMETHING_ELSE = /\breturns\b|e-?mail|newsletter|coupon|voucher|gutschein|rabatt|discount|promo|gift|cadeau|remise|cup[óo][nm]|descuento|desconto|correo|buono|sconto|korting|クーポン|メール|[优優]惠|[邮郵]件|쿠폰|이메일|할인/;
/** An order that is being packed, not a payment that isn't over. */
const HANDLED = /process(ing|ed)|bearbeit|verarbeit|en cours|en proceso|procesando|processamento|processando|in corso|elaborazione|lavorazione|behandeling|verwerkt|処理|处理|處理|처리/g;
const HANDLED_ALONE = /^((being )?processing|being processed|in bearbeitung|wird bearbeitet|en cours( de traitement)?|en proceso|procesando|em processamento|processando|in corso|in (e?laborazione|lavorazione)|in behandeling|wordt verwerkt|処理中|处理中|處理中|처리 ?중)$/;
/** Something is wrong with the payment or still has to happen, and it isn't only "The charge may take a few days to appear". */
const OPEN = compile("problem|issue|stopped|blocked|<held>|on hold|check(ed|ing)>|review|verif|authori[sz]|investigat|delayed|attempt|remaining|partial|<timed? ?out|abort|abandon|missing|<refunded>|sorry|unfortunately|<(must|still|being|requires?|required|needs|need to)>"
  + '|prüf|gesperrt|blockiert|gestoppt|angehalten|leider|teilweise|<(muss|müssen|noch)>|erforderlich|erstattet|storniert'
  + '|problème|vérif|contrôl|bloqué|remboursé|malheureusement|désolé|tentative|<manqu|<(doit|encore|toujours)>'
  + '|revis|anali[sz]|anális|bloquead|detenid|reembolsad|parcial|lamentable|<intento>|<(debe|aún|todavía)>|infelizmente|tentativa|<(deve|ainda)>|<precis'
  + '|controll?|bloccat|rimborsat|parzial|purtroppo|<tentativo|<ancora>|probleem|geblokkeerd|gestopt|terugbetaald|gedeeltelijk|deels|helaas|<(moet|nog|poging)>'
  + '|審査|確認中|問題|停止|返金され|残念|申し訳|まだ|必要|审核|審核|问题|冻结|凍結|已退款|抱歉|[遗遺]憾|尚|正在|검토|문제|차단|환불되|죄송|유감|아직|필요');
/** What the shop still wants, and what it got so far, each with an amount after it or on the next line. */
const OWED = "<due>(?= ?:)|(?<!((gift ?card|points?|rewards?|wallet|loyalty)\\s|(card|credit|account) ))<balance( due)?>|<(amount|total|payment) (due|owed|outstanding|remaining|open)>|<remaining>|<outstanding>|<(left |still )?to pay>|<you (still )?owe>"
  + '|<(offener|offen|ausstehender|ausstehend)( betrag)?>|<restbetrag|<(noch )?zu zahlen>|<saldo>|<sie schulden( uns)?>|<solde>|<reste( à payer)?>|<(restant )?dû>|<à payer>|<vous( nous)? devez>'
  + '|<pendiente( de pago)?>|<(por|a) pagar>|<adeudad[oa]>|<usted debe>|<(valor )?em aberto>|<você deve>|<da pagare>|<residuo>|<(importo )?dovuto>|<openstaand( bedrag)?>|<(nog )?te betalen>|<restbedrag|<verschuldigd>'
  + '|残高|残額|未払い?(額|金額)?|[余餘][额額]|欠款|[未待]付(款|金[额額])?|잔액|미납(금|액)?|미결제 ?(금액|액)?';
const GOT = "<paid>|<received>(?= ?:)|<payments?( (received|made))?>|<(money|amount) received>|(?<!<(tax|vat|fees?|shipping) )<charged>|<(bereits |davon )?(be|ge|ange)zahlt>|<zahlung(en)?>|<(déjà )?(payée?|réglée?|versée?)>|<paiements?( reçus?)?>|<(pagad|abonad)[oa]>|<pagos?>|<pag[oa]>|<pagamentos?>|<pagat[oa]>|<pagament[oi]>|<betaald>|<betaling(en)?>|<voldaan>"
  + '|支払い?済み?(額|金額)?|(支払い?|入)金額|[实實已]付(款|金[额額])?|支付金[额額]|결제 ?(금액|액)|입금 ?액';
const CODE = '(?:eur|usd|gbp|chf|cad|aud|nzd|sek|nok|dkk|isk|kr|pln|zł|czk|huf|ron|bgn|try|uah|rub|jpy|cny|rmb|krw|hkd|twd|sgd|myr|thb|idr|php|vnd|inr|pkr|aed|sar|qar|kwd|ils|egp|zar|ngn|kes|brl|mxn|ars|clp|cop|pen)';
const AMOUNT = `[\\s:=–—-]*(?:<(?:of|is|now|today|so far|to date|von|heute|de|di|van)>[\\s:]*)*(?<money>(?:\\p{L}{0,2}\\p{Sc}|<${CODE})? ?(?<figure>\\p{Nd}[\\p{Nd}.,]{0,14})(?!\\p{Nd}|[:/%])(?: ?\\p{Sc}| ?${CODE}>|[円元원])?)`;
const owedOrNot = compile(`(?:${OWED})${AMOUNT}`, 'gu'), gotOrNot = compile(`(?:${GOT})${AMOUNT}`, 'gu');
const owedAfter = compile('(?:\\p{Sc} ?(?<figure>\\p{Nd}[\\p{Nd}.,]{0,14})|(?<!\\p{Nd}|[.,])(?<earlier>\\p{Nd}[\\p{Nd}.,]{0,14}) ?\\p{Sc}) (?:is |are |still |noch )*<(?:due|owed|outstanding|remaining|unpaid|left to pay|to pay|offen|fällig)>', 'gu');
/** An amount with its currency or its cents, or a number that has the rest of its line for itself. */
const isMoney = (money: string, rest: string): boolean => /[\p{Sc}\p{L}]|[.,]\p{Nd}/u.test(money) || /^ *(\n|$)/.test(rest);
const isZero = (figure: string): boolean => !/[^0.,]/.test(figure);
/** What thank-you pages say beside the payment: free of charge, and not that nothing was charged, how long the shop takes, no returns, and that it hopes you like it. */
const HARMLESS = compile("<(no|without( any)?) (extra|additional) (charges?|costs?|fees?)>|<free of charge>|^(free )?(shipping|delivery|returns?):? (at )?no charge$|^(order )?processing times?:? (is )?\\p{Nd}{1,3}( ?([–—-]|to) ?\\p{Nd}{1,3})? (business |working )?(hours?|days?|weeks?)$"
  + "|<(can't|cannot) wait (for you )?to (see|hear|meet|share|show|send|ship)>|<(do not|don't|cannot|can't) accept (any )?(returns|refunds|exchanges|cancell?ations)>|<esperamos que (l[aeo]s? |te |os )?(disfrut|gust|encant|gost|aproveit)\\p{L}*", 'gu');
/** Where the shop's email may have ended up. */
const SPAM = compile('<spam[- ]?(folder|ordner|filter|box|mail|map)|<spams>|<(dossier|courriers?|carpeta|bandeja|cartella|posta|caixa|pasta|map)( de| du)? spam>|<junk ?(e?-?mail|folder)|indésirable|no deseado|indesiderata|lixo eletr|ongewenste|迷惑メール|垃圾[邮郵]件|스팸');
const BILL = /invoice|rechnung|factu|fattur|unpaid|unbezahlt|impay|impagad|onbetaald|pending|overdue|ausstehend|attente|pendi?ente|attesa|sospeso/;
/** What a form says about a card that isn't in it any more. */
const AGAIN = compile('<(try|retry) again>|<versuch(en|e) (sie )?es (\\p{L}+ )?(erneut|noch|später|wieder)( einmal)?|<réessay\\p{L}*|<(vuelv[ae]|vuelvas?) a intentar\\p{L}*|<int[eé]nt\\p{L}* (de nuevo|otra vez|nuevamente|más tarde)>|<tent(e|ar|a) (novamente|de novo|mais tarde)>|<riprov\\p{L}*|<probeer (het )?(later |dan )?(opnieuw|nogmaals|nog)( eens)?>|<opnieuw (te )?prober\\p{L}*|(もう一度|再度)お?(試し|やり直し?て?)(ください)?|[重再][试試]|다시 시도(해 ?(주세요|주십시오|보세요)|하세요)?', 'gu');
/** Every other footer has it. */
const OFFER = /\bbuy now,? (and )?pay later\b|\bpay in (\d+|three|four|installments|instalments)\b|^payment method:? pay (by|with) (credit |debit )?card$|^(secure payments?|sichere zahlung|paiement sécurisé|pago seguro|pagamento (seguro|sicuro)|veilig betalen)$/g;
const CARTS = '<(cart|basket|bag)>|warenkorb|<panier>|<carrito>|<cesta>|<carrinho>|<carrello>|winkelwagen|winkelmand|カート|购物车|購物車|장바구니', CART = compile(CARTS);
/** "Cart (0)" can't be a cart with this total in it. */
const EMPTY = compile(`^\\P{Nd}{0,20}(${CARTS})[ (:]{0,3}0\\)?$`);
/** A list of earlier orders, where one of them can be paid and cost the same. */
const EARLIER = compile('<((my|your|past|previous|recent|earlier|all) (orders|purchases)|(order|purchase|payment|transaction) history|orders|purchases|transactions)>|<bestellungen>|bestell(verlauf|übersicht|historie)|<commandes>|<historique|<pedidos>|<historial|<hist[oó]rico|<compras>|<ordini>|<storico|<acquisti>|<bestellingen>|bestel(geschiedenis|overzicht)|(注文|購入)(履歴|一覧)|(我的|历史|歷史|全部|所有)[订訂][单單]|[订訂][单單]列表|주문 ?(내역|목록|조회)');
/** What a form says about what stands in its fields. */
const FIELDS = compile('number|nummer|num[ée]ro|número|code|código|codice|<dat[ea]>|datum|fecha|cvv|cvc|expir(y|ation|es)|incomplet|invalid|ungültig|unvollständig|inválid|non valid|ongeldig|onvolledig|番号|コード|期限|[无無]效|号码|號碼|번호|유효');
/** That there wasn't enough money, which no other sentence says. */
const NO_MONEY = compile('nicht (ausreichend |genügend )?gedeckt|(unzureichend|mangelnd|fehlend)e[ns]? (konto)?(deckung|guthaben)|(kein|nicht) (ausreichend|genügend)\\p{L}* (guthaben|geld|deckung)|(fonds|solde|provision) insuffisant|(fondos|fundos|saldo) insuficiente|(fondi|saldo|credito) insufficient[ei]|onvoldoende (saldo|tegoed)|(saldo|tegoed) (is )?(ontoereikend|onvoldoende)|残高[がは]?(不足|足り)|[余餘][额額]不足|[资資]金不足|잔액[이은]? ?부족');
const DECLINED = /declined|refused|rejected|denied|abgelehnt|verweigert|zurückgewiesen|refusé|décliné|rejeté|rechazad|denegad|declinad|recusad|negad|rejeitad|rifiutat|negat[oa]|respint|geweigerd|afgewezen|afgekeurd|拒否|拒绝|拒絕|거절|거부/;
const aboutFields = (line: string): boolean => FIELDS.test(plain(line)) && !DECLINED.test(plain(line));

const plain = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[\u2018\u2019]/g, "'");
/** A line without its numbers, so that a countdown or a cart that grew is still the same line. */
export const lineKey = (line: string): string => { const words = plain(line).replace(/\p{Nd}+/gu, '').trim(); return /\p{L}/u.test(words) ? words : line; };

type Verdict = 'refused' | 'waiting' | 'thanks';
/** `order` thanks for the order or the payment, `placed` says plainly that it is there, and `confirmed` may also be a line in a list of earlier orders. `unclear` is about the payment and `vague` about the order, or a payment with a number beside it. A `label` is "Payment method", and `broken` an error that doesn't say that it was the payment. `later` is an order that isn't on its way yet. */
type Said = Verdict | 'order' | 'placed' | 'confirmed' | 'doubtful' | 'handled' | 'unclear' | 'vague' | 'label' | 'broken' | 'later' | null;
/** What one sentence says to someone who knows this language. */
function judge(whole: string, is: typeof KNOWN[number]): Said {
  const sentence = whole.replace(OFFER, '').trim();
  if (sentence.endsWith('?')) return null; // "Payment complete?"
  if (SPAM.test(sentence) && !is.noun.test(sentence) && !DECLINED.test(sentence) && !BILL.test(sentence) && !is.wrong.test(sentence) && !is.refused.test(sentence.replace(AGAIN, ''))) return null; // "Check your spam folder or try again"
  if (/^(bestellung|kauf|buchung) widerrufen$/.test(sentence)) return 'waiting'; // a link to withdraw, or an order that was withdrawn
  const certain = sentence.replace(is.maybe, ''), happened = is.needless.test(certain) || SOMETHING_ELSE.test(certain) ? '' : certain;
  const money = MONEY.test(certain) || /\bfunds\b/.test(certain), payment = is.pay.test(certain) || money || DECLINED.test(certain) || /\b(authori[sz]|autoris)ation\b/.test(certain);
  if (is.direct.test(certain) || is.wrong.test(happened) || NO_MONEY.test(certain)) return payment || NO_MONEY.test(certain) ? 'refused' : 'broken';
  if (is.refused.test(certain) && ERROR.test(certain) && !is.pay.test(certain) && !money && !DECLINED.test(certain) && !is.refused.test(certain.replace(AGAIN, '').split(ERROR).join(' ')) && (SOMETHING_ELSE.test(certain) || !is.order.test(certain))) return 'broken';
  if (is.alone.test(sentence)) return 'refused';
  if (is.broke.test(certain)) return payment ? 'refused' : 'broken';
  if (is.refused.test(certain) || (is.noun.test(happened) || MONEY.test(happened)) && is.undone.test(happened) || is.pay.test(happened) && is.failed.test(happened)) return payment ? 'refused' : 'broken'; // "Returns are not accepted on this order" is no refusal
  if (SPAM.test(sentence) && BILL.test(sentence)) return 'waiting'; // "Invoice unpaid, look in your spam folder"
  // Chinese, Japanese and Korean don't put spaces between all words, so there three letters count as one.
  const words = /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]/.test(sentence) ? Math.ceil(sentence.length / 3) : sentence.match(/[\p{L}']+/gu)?.length ?? 0;
  const pays = is.pay.test(sentence), orders = is.order.test(sentence), not = is.not.test(sentence), doubt = not || [is.doubt, is.failed, is.refused].some(sign => sign.test(sentence));
  if (is.waiting.test(sentence)) return orders && !pays && !is.waiting.test(sentence.replace(HANDLED, '')) ? 'handled' : 'waiting';
  if (money && SOMETHING_ELSE.test(certain) && is.undone.test(certain)) return 'waiting';
  if (doubt && (pays || words === 1) || orders && is.later.test(sentence)) return pays && (OPEN.test(sentence) || SOMETHING_ELSE.test(certain) && (is.undone.test(certain) || is.failed.test(certain))) ? 'waiting' : pays || !orders ? 'doubtful' : 'later';
  if (words <= 6 && is.undone.test(happened) && !orders) return 'broken'; // "It didn't go through"
  // "Order placed" and "Order #1000 completed" stand in every list of earlier orders.
  if (is.confirmed.test(sentence) && !doubt && !is.around.test(sentence)) return !/\p{Nd}|:/u.test(sentence) && (pays || words > 3) ? 'placed' : 'confirmed';
  if (is.thanks.test(sentence) && !not && !is.failed.test(sentence)) return pays || orders ? 'order' : SPAM.test(sentence) ? null : 'thanks';
  if (doubt && is.order.test(happened)) return 'vague';
  const numbered = /\p{Nd}/u.test(sentence);
  if (pays && is.around.test(sentence) && (numbered || words <= 3)) return 'label';
  return !pays || words === 1 ? null : numbered ? 'vague' : 'unclear';
}

/** "Amount due: $0.00" and nothing else on that line is nothing open. */
const zeroGone = (all: string, ...found: unknown[]): string => { const [at, whole, { figure, earlier }] = found.slice(-3) as [number, string, { figure?: string; earlier?: string }]; return isZero((figure ?? earlier)!) && /^ *(\n|$)/.test(whole.slice(at + all.length)) ? '' : all; };
/** What the lines say, each sentence for itself. */
function sayings(lines: string[]): Set<Said> {
  const sentences = plain(lines.join('\n')).replace(owedOrNot, zeroGone).replace(owedAfter, zeroGone).split(/\n|\u3002|[.!;](?=\s|$)|(?<=\?)/).map(sentence => sentence.replace(HARMLESS, '').trim()).filter(Boolean)
    .flatMap(sentence => { const [, of, value] = STATUS.exec(sentence) ?? []; return value && !SOMETHING_ELSE.test(of!) && !(HANDLED_ALONE.test(value) && KNOWN.some(is => is.order.test(of!) && !/\p{L}/u.test(of!.replace(is.order, '').replace(/^your /, '')))) ? [sentence, value] : [sentence]; });
  return new Set(sentences.flatMap((sentence): Said[] => {
    const each = KNOWN.map(is => judge(sentence, is));
    // Two languages can share a word for the payment, and then only one of them understands the rest.
    if (each.some(kind => kind === 'order' || kind === 'placed' || kind === 'confirmed' || kind === 'thanks' || kind === 'label')) return each.filter(kind => kind !== 'unclear' && kind !== 'vague');
    return PAYMENT_ELSEWHERE.test(sentence) ? [...each, 'unclear'] : each;
  }));
}

/**
 * The end the lines tell of. A refusal in one sentence counts before everything else, and "please wait" before thanks.
 * Thanks alone are only enough when nothing else about the payment or the order is left open.
 */
export function verdict(lines: string[]): Verdict | null {
  const said = sayings(lines), has = (...kinds: Said[]): boolean => kinds.some(kind => said.has(kind));
  if (has('refused') || has('broken') && !has('order', 'placed', 'confirmed', 'thanks')) return 'refused';
  if (has('waiting', 'handled', 'later', 'doubtful', 'unclear', 'broken')) return 'waiting';
  return has('placed', 'confirmed') ? 'thanks' : has('order', 'thanks') ? has('vague') ? 'waiting' : 'thanks' : null;
}
/**
 * Whether the lines of a page at another address than the checkout's are the shop's word for this order. The cart, an
 * account with earlier orders and a product can all show the total, so without such a word it is none. A sentence about the
 * payment that isn't understood here is enough for "not certain". One about the order alone, such as when it ships, isn't.
 */
export function isOrder(lines: string[]): boolean {
  const said = sayings(lines), has = (...kinds: Said[]): boolean => kinds.some(kind => said.has(kind)), names = (what: RegExp): boolean => lines.some(line => what.test(plain(line)) && !(what === CART && EMPTY.test(plain(line))));
  if (has('refused', 'waiting', 'broken', 'doubtful', 'unclear')) return false;
  if (has('order') || has('placed') && (has('thanks') || !names(CART) && !names(EARLIER))) return true;
  return has('thanks') && !has('handled', 'later', 'vague') && !names(CART) && !names(EARLIER);
}
/** Whether the page shows money that is still open, or that nothing was paid so far. It takes all lines, because an amount may have stood there before. */
export function owes(lines: string[]): boolean {
  const text = plain(lines.join('\n')), rest = (found: RegExpExecArray): string => text.slice(found.index + found[0].length);
  return /\bpaid:? ?0 ?%/.test(text) || [...text.matchAll(owedOrNot)].some(found => !isZero(found.groups!.figure!) && isMoney(found.groups!.money!, rest(found)))
    || [...text.matchAll(gotOrNot)].some(found => isZero(found.groups!.figure!) && (isMoney(found.groups!.money!, rest(found)) || !found[0].includes('\n')))
    || [...text.matchAll(owedAfter)].some(({ groups }) => !isZero((groups!.figure ?? groups!.earlier)!));
}
/** Whether one of the lines says that the payment was refused, and not only that something in a field is wrong or to try again. */
export const isRefusal = (lines: string[]): boolean => lines.some(line => sayings([plain(line).replace(AGAIN, '')]).has('refused') && !aboutFields(line));
/** Whether one of the lines tells of any other error, or that something didn't go through. */
export const isTrouble = (lines: string[]): boolean => lines.some(line => { const said = sayings([line]); return (said.has('broken') || said.has('refused')) && !aboutFields(line); });
/** Whether a line answers the payment, and isn't only about what stands in the card fields. */
export const isAnswer = (line: string): boolean => verdict([line]) === 'thanks' || isRefusal([line]);

/** Every kind of digit as the plain one, so that no way to write a number is missed. A digit in a circle that has no plain form is a dot. */
const readable = (text: string): string => text.normalize('NFKC').replace(/\p{Nd}/gu, digit => {
  let before = 0;
  while (/\p{Nd}/u.test(String.fromCodePoint(digit.codePointAt(0)! - 1 - before))) before++;
  return String(before % 10);
}).replace(/(?![\d〇])\p{N}/gu, '•');

/**
 * Every word of the shop's page goes through here before it leaves the browser: the part of these lines that matters most.
 * With the card at hand it is null when more than four digits in a row of its number stand in it, whatever is between them,
 * or its first four, since GBrain itself tells the last four. Without the card, as in a later look, there is nothing to compare with, so no digit is left.
 */
export function forOwner(lines: string[], number: string | null, cvc: string | null): string | null {
  if (number) {
    const digits = readable(lines.join('\n')).replace(/\D/g, ''), [first, last] = [number.slice(0, 4), number.slice(-4)], begins = digits.indexOf(first);
    for (let at = 0; at + 5 <= number.length; at++) if (digits.includes(number.slice(at, at + 5))) return null;
    if (begins >= 0 && (first !== last || digits.includes(last, begins + 4))) return null;
  }
  const from = Math.max(0, lines.findIndex(line => verdict([line]) !== null) - 1), text = readable(lines.slice(from).join('\n'));
  const code = cvc && compile(`(?<!\\d)${[...cvc].join('[\\s\\p{Cf}\\p{M}\\p{Pd}]{0,3}')}(?!\\d)`, 'gu');
  return [...(number ? code ? text.replace(code, '•'.repeat(cvc.length)) : text : text.replace(/\p{N}/gu, '•'))].slice(0, 600).join('').trim() || null;
}

/** The shop's own word for the order, to be quoted: its sentence and the number it gave the order. */
export interface Confirmation { says: string | null; order_number: string | null }
const NUMBER = compile(`(?:${Object.values(LANGUAGES).map(({ order }) => order).join('|')}|bestell|auftrags?)(?:(?!xx)\\p{L}){0,8}(?:[ .-]{0,2}(?:number|no|nr|id|ref(?:erence)?|nummer|num[ée]ro|número|n[°º]|番号|[编編]?[号號]码?|번호))?(?: (?:is|lautet|est|es|è|é)(?=[ :：#№\\n]))?(?<gap>[ .:：#№\\n-]{0,6})(?<number>(?=[a-z\\d-]{0,27}\\d{3})(?!\\d{4}-\\d\\d-\\d\\d)[a-z\\d][a-z\\d-]{1,28}[a-z\\d])(?![\\p{L}\\d]|[.,/:]\\d|\\s?\\p{Sc}|-+[\\p{L}\\d])`, 'iu');
const tidy = (text: string): string => text.normalize('NFKC').replace(/[\p{C}\s]+/gu, ' ').trim();
/** The number the shop gave the order, what stands between it and the word for it, and the rest of its line. */
function orderIn(lines: string[]): { order: string; gap: string; rest: string } | null {
  const text = lines.map(tidy).join('\n'), found = NUMBER.exec(text);
  return found && { order: found.groups!.number!, gap: found.groups!.gap!, rest: text.slice(found.index + found[0].length).split('\n', 1)[0]! };
}
export const confirmation = (lines: string[]): Confirmation => ({ says: tidy(lines.find(line => verdict([line]) === 'thanks') ?? '') || null, order_number: orderIn(lines)?.order ?? null });

/** What may stand around an order number for it to be quoted without the card: before it one ":" or "#", after it nothing, a word, a small count or a date. Anything else could be the rest of a card number, or the signs that hide it. */
const LEADS_IN = /^\.?\s*[:：-]?\s*[#№]?\s*$/u, STANDS_ALONE = /^(?:[.,;:!)]?$| ?[.,;:!)|\p{Pd}]? ?(?:\(?(?:\d\d? )?(?!x+(?!\p{L}))\p{L}|(?:20\d\d([./-])(?:0?[1-9]|1[0-2])\1[0-3]?\d|[0-3]?\d([./-])[0-3]?\d\2 ?20\d\d)(?!\d)))/iu;
/**
 * The shop's sentence and the order number from these lines as they may leave the browser. The number and the code are null
 * when the card isn't known any more: then an order number is only quoted when it is shorter than a card number and
 * nothing in or around it looks like the rest of one.
 */
export function quoted(lines: string[], number: string | null, cvc: string | null): { shop_says?: string; order_number?: string } {
  const { says } = confirmation(lines), sentence = says && forOwner([says], number, cvc), found = orderIn(lines);
  const alone = found && (number ? forOwner([found.order + found.rest], number, cvc) : found.order.replace(/\D/g, '').length < 12 && !/x-*x|--/i.test(found.order) && LEADS_IN.test(found.gap) && STANDS_ALONE.test(found.rest));
  const order = alone ? number ? forOwner([found.order], number, cvc) : found.order : null;
  return { ...(sentence ? { shop_says: [...sentence].slice(0, 200).join('') } : {}), ...(order ? { order_number: order } : {}) };
}
