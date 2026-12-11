// Keep an urgent, well-defined payments warning independent of model phrasing.
export function finnSafetyReply(question) {
  const pin = /\bupi[\s-]+pin\b|\bupi\b.{0,30}\bpin\b|यूपीआई.{0,12}पिन/iu;
  const receiving = /\b(receiv\w*|buyer|collect request|refund|qr)\b|पैसे (?:लेने|पाने)|paise (?:lene|paane)/iu;
  const suspicious = /\b(scam|fraud|suspicious|anyone|ask\w*|claim\w*|enter\w*|scan\w*)\b|ठगी|धोखाधड़ी|मांगा|माँगा|डाला|scam|maanga|dala/iu;
  if (!pin.test(question) || !receiving.test(question) || !suspicious.test(question)) return "";

  if (/\bhinglish\b/iu.test(question)) return [
    "Paise receive karne ke liye UPI PIN enter karne ki zarurat nahi hoti. Buyer ke QR ya collect request ko approve mat karein.",
    "Agar suspicious screen mein PIN enter kiya hai, **abhi apne bank ke official channel se sampark karein**, debit dikhne ka wait na karein.",
    "Chat aur transaction evidence sambhal kar rakhein. India mein cyber fraud ke liye **1930** ya official reporting portal use karein.",
  ].join("\n\n");

  if (/\b(?:in|reply in|answer in)\s+hindi\b|[\u0900-\u097f]/iu.test(question)) return [
    "पैसे प्राप्त करने के लिए UPI PIN डालने की ज़रूरत नहीं होती। खरीदार का QR या भुगतान अनुरोध स्वीकार न करें।",
    "अगर आपने किसी संदिग्ध स्क्रीन पर PIN डाला है, तो **तुरंत बैंक के आधिकारिक माध्यम से संपर्क करें**। खाते से पैसे कटने का इंतज़ार न करें।",
    "चैट और लेनदेन का सबूत सुरक्षित रखें। भारत में साइबर धोखाधड़ी की रिपोर्ट **1930** या आधिकारिक रिपोर्टिंग पोर्टल पर करें।",
  ].join("\n\n");

  return [
    "**Receiving money does not require your UPI PIN.** Stop interacting with the buyer and decline their QR or collect request.",
    "If you already entered your PIN in that flow, **contact your bank now through its official app or number**, even if you see no debit. Ask how to secure the account and dispute anything unauthorized.",
    "Keep the chat and transaction evidence. In India, report suspected cyber fraud through **1930** or the official reporting portal. Avoid anyone asking you to pay a recovery fee.",
  ].join("\n\n");
}
