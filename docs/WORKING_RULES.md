# IBVAP — MANDATORY WORKING RULES

These rules govern all engineering, repair, debugging, and verification work on the Intelligent Border Vehicle Analytics Platform (IBVAP) repository. They must be read and adhered to before undertaking any task.

---

## Mandatory Engineering Rules

1. **Work only on issues listed in `OPEN_ISSUES.md`**. No unrelated refactors, renames, redesigns or dependency upgrades.
2. **Inspect the actual repository and running stack before changing anything**. Never assume code behavior or architecture without checking running services and source code.
3. **Preserve the existing architecture and working features**. Do not tear down existing subsystems or replace working microservices.
4. **Use the existing `fix/ibvap-stability` branch throughout this repair series**. Do not create a new branch for every task.
5. **Create a baseline Git tag only if an appropriate baseline does not already exist**. Never overwrite existing tags (e.g. `baseline-nov27`).
6. **Preserve user changes and never use destructive Git commands** (e.g. `git reset --hard`, `git clean -fd`, `git checkout .` without explicit need/consent).
7. **Reproduce each bug and write a test before fixing it**. Show the actual failing result, implement the fix, and show the passing result.
8. **After each change, run relevant targeted regression tests**. At the end of each task, run all relevant previously passing suites and `npm run golden`.
9. **Never hide failing tests, weaken assertions, or use mock results as proof of real application functionality**.
10. **Verify features through the actual running UI using my real workflow**: upload the street clip, use the actual playback controls, and observe the application during playback.
11. **Do not substitute Analyze & Play for my normal playback workflow when testing a live-playback issue**. Test both modes separately if both exist.
12. **Never claim something works unless it has been verified**. Use `NOT VERIFIED` when evidence is missing.
13. **Never state model versions, technologies, counts, FPS, confidence, or performance numbers without reading runtime configuration or measuring them**.
14. **Never expose API keys, passwords, or tokens**.
15. **Do not merge, push, deploy, or release without my explicit permission**.
16. **If a change causes a regression, investigate the cause**. Do not blindly reset or discard unrelated work. Roll back only the isolated change when necessary and safe.
17. **At the end of each task, report files changed, tests added, actual results, remaining bugs, and an updated `OPEN_ISSUES.md`**.
