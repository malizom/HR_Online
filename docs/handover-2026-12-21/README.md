# Handover from the original ChatGPT-hosted portal (21 December 2026)

Reference material only. These files describe the first version of the MVR People & Leave portal, which ran as a
ChatGPT-hosted site, and the post-onboarding scope requested for it. This repository replaced that codebase on
3 November 2026; nothing here is code to copy in.

- `MVR_Attorneys_Master_Build_File.md` — requirements, status, module field lists (Appendix C), known gaps
  (Appendix D) and acceptance tests (Appendix E) for the old portal.
- `module-definitions.json` — the same 15 module definitions in machine-readable form.

How to use it:

- **Requirements check:** compare the Appendix C field lists with this portal's forms when a feature is hardened.
- **Test cases:** Appendix E is a source of acceptance tests for the later-release features.
- **Do not follow** its architecture, roles or data model. Where it differs from `CLAUDE.md` and the design library
  (hosting, the `approver` role, the single `records` table, free status changes, single tenancy), this repository's
  rules stand.

The review of this pack against this codebase, including the 12 gaps to take through the scope register, is in the
Claude Doc "MVR People Portal — Build pack review and development prep":
https://claude.ai/artifact/EsYjioh7vqWNjwvtieJL9L

Not included: the old portal's source code and draft backend files (kept in the original build pack ZIP).
