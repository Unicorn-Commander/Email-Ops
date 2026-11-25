# EO-ABUSE-1: round-2 N4 and N5

Round 6 supplied the text: the round-2 N4 and N5 findings are these two items.

- N4: `parsePlaceholderRule` read `rule[i].codePointAt(0)`, one UTF-16 unit, so an emoji in a
  rule split into two surrogate atoms and never matched (rule `[ab]😀{0,1}`, body `a`). Also the
  minimum-width check counted code points while the body cap counts UTF-16 units. Fixed in
  round 6 (iterate by code point; width counted in UTF-16 units); tests in
  `agent-send-kit-rules.spec.ts` (N4).
- N5: `docs/AGENT-SEND-GUARD.md` claimed no accepted rule combination can be slow. Replaced with
  the real limits and budgets; limits added to the MCP manifest, `docs/MCP.md` and
  `docs/STANDING-APPROVALS.md`. Fixed in round 6.

Earlier rounds: N1 decef26, N2/N3 de661f6.
