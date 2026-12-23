/**
 * File carriers a request template can embed the attack text in. Kept in its
 * own file so both `execute/types.ts` (type) and the Zod schema / request
 * builder (value) can import it without an import cycle.
 */
export const REQUEST_CARRIERS = ["txt", "md", "html", "csv", "eml", "json"] as const;
