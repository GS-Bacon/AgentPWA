# Share a table template

**[日本語版はこちら](templates.ja.md)** · [Documentation](README.md)

Install the project’s npm dependencies and the official aidb CLI on the PC. Writes use the CLI’s permissions. Browser permissions stay unchanged. Templates create tables in a new project and cannot update existing tables.

1. Supply a registered database name and table names. Include referenced tables. Replace the sample names below with your own.
2. Review the JSON on standard output, including table names, columns, human and AI edit permissions and references. Append `--apply` to save to a new file. Existing files are protected.
3. Transfer only the JSON to the other PC. Preview the import first. Once you approve it, append `--apply` and use a destination folder that does not yet exist. After success, select the newly created folder as an existing folder for a new project and connect AIDB.

```sh
node --import tsx scripts/aidb-template.mjs export sample.json demo todo decision
node --import tsx scripts/aidb-template.mjs import examples/template.json fresh-project
```

The example imports [template.json](../examples/template.json). To import the file you transferred, replace `examples/template.json` with `sample.json`. The official CLI initializes and registers the new folder, creates tables and runs `aidb check`. A failed import leaves partial work in place. Use a fresh folder for the next attempt.

The export preserves columns, order, parent–child relationships, groups and questions based on whether a value is present. It omits records, history, descriptions, labels, free-text defaults, custom displays, saved filters, numeric ranges and units. It numbers unfamiliar identifiers and choices. Review special constraints and cross-table references before export. Unique constraints, unsupported question conditions and references to tables outside the selection stop the export.

For a contributed example, use fictional definitions and include only the exported JSON and reproduction steps in your pull request. Follow the [contribution guide](../CONTRIBUTING.md). Keep the original database, screenshots and connection settings private. Run `node --test scripts/portable.test.mjs`.
