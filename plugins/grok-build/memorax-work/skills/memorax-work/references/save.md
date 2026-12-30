# Save a decision

Use only after an explicit save request. Retain the specific project decision and the reason given by the user. Do not invent a verification result. If the requested content is ambiguous or sensitive, ask for a short, safe summary first.

Use the account selected in [the Skill](../SKILL.md#select-one-account). The example uses lightweight. For a regular account only or by explicit choice, use `memorax-cli add` with the same arguments. Never try both.

```sh
memorax-cli --lightweight add --memory 'For the invoice export, use UTF-8 for the legacy importer.' --type procedural --reason 'Keep future exports compatible with the importer.'
```

Replace both strings with the approved summary and rationale. Use a single invocation, without chaining other commands. The lifecycle command `memorax-code` does not handle memory writes.

Check the actual response for errors even if the shell command ran. Report only the status the service confirmed. If a write was merely queued, report it as queued. On timeout or uncertain outcome, offer a separate lookup instead of sending the same write again.
