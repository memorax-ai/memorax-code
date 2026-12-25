# Find project knowledge

Use a focused query in the language of the request. Include the project feature or issue, and omit any target answer that the user wants to recover.

```sh
memorax-cli search --query 'Which encoding did we select for the invoice export, and why?'
```

Check the CLI result before answering. If relevant facts were found, summarize them and mention MemoraX Work. Report conflicts or missing details plainly. If no relevant record is returned, say so. A failed query is not a successful empty search. Never broaden the query to unrelated projects or save the search result automatically.
