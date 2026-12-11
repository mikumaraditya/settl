import { lessons, sources } from "./library.js";

export const maxLessons = 3;
export const maxKnowledgeChars = 2800;

const normalize = text => String(text ?? "").normalize("NFKC").toLowerCase()
  .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const index = lessons.map(lesson => ({
  lesson,
  phrases: [...lesson.tags, ...lesson.phrases].map(normalize).map(term => ({ term, weight: term.includes(" ") ? 6 : 3 })),
}));
const includes = (text, term) => (" " + text + " ").includes(" " + term + " ");

function ranking(text) {
  return index.map(({ lesson, phrases }) => ({ lesson, score: phrases.reduce((total, { term, weight }) => total + (includes(text, term) ? weight : 0), 0) }))
    .filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
}

export function retrieveFinnKnowledge(question, previousQuestion = "") {
  const text = normalize(question);
  const here = ranking(text);
  // Borrow the previous topic only for a short, explicitly referential follow-up.
  const followUp = /^(and |what about |what if |how about |then |does that |how long |how much |can i still )/u.test(text) && text.split(" ").length <= 15;
  if (!here.length && followUp) return ranking(normalize(previousQuestion)).slice(0, 1).map(({ lesson }) => lesson);
  const history = followUp ? ranking(normalize(previousQuestion)).map(({ lesson }) => lesson.id) : [];
  const leading = here[0]?.lesson;
  return here.map(({ lesson, score }) => ({ lesson, score: score
    + (history.includes(lesson.id) ? 2 : 0) + (leading?.related.includes(lesson.id) ? 1 : 0) }))
    .sort((a, b) => b.score - a.score).slice(0, maxLessons).map(({ lesson }) => lesson);
}

export function prepareFinnKnowledge(question, previousQuestion) {
  let instruction = "";
  const refs = new Set();
  const matches = retrieveFinnKnowledge(question, previousQuestion);
  for (const lesson of matches) {
    const links = lesson.references.map(id => sources[id].title).join(", ");
    const snippet = [
      lesson.title, lesson.concept, "Example: " + lesson.example, "Apply: " + lesson.action,
      "Caution: " + lesson.caution, "References: " + links,
    ].join("\n");
    if (instruction.length + snippet.length + 2 > maxKnowledgeChars) break;
    instruction += (instruction ? "\n\n" : "") + snippet;
    for (const id of lesson.references) refs.add(id);
  }
  return { instruction, sourceIds: [...refs], topicIds: matches.map(lesson => lesson.id) };
}

export function finnReferenceLinks(ids = []) {
  return [...new Set(ids)].filter(id => Object.hasOwn(sources, id))
    .map(id => ({ title: sources[id].title, url: sources[id].url }));
}
