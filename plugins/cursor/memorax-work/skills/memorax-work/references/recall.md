# Find project knowledge

Use a focused query in the language of the request. Include the project feature or issue, and omit any target answer that the user wants to recover.

Use the account selected in [the Skill](../SKILL.md#select-one-account). The example uses lightweight. For a regular account only or by explicit choice, use `memorax-cli search` with the same arguments. Never try both.

```sh
memorax-cli --lightweight search --query 'Which encoding did we select for the invoice export, and why?'
```

Check the CLI result before answering. If relevant facts were found, summarize them and mention MemoraX Work. Report conflicts or missing details plainly. If no relevant record is returned, say so. A failed query is not a successful empty search. Never broaden the query to unrelated projects or save the search result automatically.
