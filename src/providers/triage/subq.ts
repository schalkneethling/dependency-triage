import { createHttpClient } from "../../http.ts";
import { count, isIn, isToken, parse, toProviderError } from "../answers.ts";
import { ProviderError, type Tokens } from "../types.ts";
import type { Answers, Questions, TriageProvider } from "./types.ts";

// SubQ's Decisions API: https://docs.subq.ai/endpoints/decisions-api/

const API = "https://api.subq.ai/v1";
const MODEL = "subq-snap-1.3";

export const subq: TriageProvider = {
  id: "subq",
  name: "SubQ",
  model: MODEL,
  keyInput: "subq-api-key",
  connect({ key, fetch }) {
    const http = createHttpClient({ allowed: API, fetch });
    return async (state, questions, signal) => {
      // The error of `fetch` for a header with a line break quotes the whole header.
      if (!isToken(key)) {
        throw new ProviderError(
          "auth",
          "it has a space, a line break, or another invalid character",
        );
      }
      // Without `store: false`, SubQ keeps the text for up to 60 days:
      // https://docs.subq.ai/using-the-api/data-retention/#skip-storage-for-one-request
      const question = { model: MODEL, store: false, state, questions };
      const headers = { authorization: `Bearer ${key}` };
      let body: string;
      try {
        body = await http.ask(`${API}/systemone`, headers, question, errorType, signal);
      } catch (error) {
        throw toProviderError(error, { auth: [401, 402, 403], "invalid-item": [400, 413, 422] });
      }
      const { answers, usage } = parse(body) ?? {};
      const tokens = { input: count(usage?.input_tokens), output: count(usage?.output_tokens) };
      return { answers: readAnswers(questions, answers, tokens), tokens };
    };
  },
};

function errorType(body: string): string {
  const type: unknown = parse(body)?.detail?.error_type;
  return typeof type === "string" ? type.slice(0, 50) : "";
}

/** Rejects the whole answer when one part does not have the documented form. */
// oxlint-disable-next-line typescript/no-explicit-any
function readAnswers<Q extends Questions>(questions: Q, answers: any, tokens: Tokens): Answers<Q> {
  const read = Object.entries(questions).map(([name, question]) => {
    const answer = answers?.[name];
    if (question.type === "noul") {
      if (!isIn(answer?.noul, 1)) {
        throw new ProviderError("invalid-answer", name, { tokens });
      }
      return [name, { noul: answer.noul }];
    }
    const { choice, probabilities, confidence } = answer ?? {};
    const options = Object.keys(question.criteria);
    if (
      !options.includes(choice) ||
      !options.every((option) => isIn(probabilities?.[option], 1)) ||
      !isIn(confidence, 1)
    ) {
      throw new ProviderError("invalid-answer", name, { tokens });
    }
    return [name, { choice, probabilities, confidence }];
  });
  return Object.fromEntries(read);
}
