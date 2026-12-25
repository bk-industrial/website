# Editing the words

Every word people read in BKIA Finances, from page titles and buttons to the sign-in email and the fixed sentences of the member invoice, lives in one file: `src/text.json`. You can change any of it by hand without touching code.

To edit, open [src/text.json](src/text.json) on GitHub, press the pencil, change the words you want and commit to `main`. Workers Builds deploys the change in a minute or two.

A few things keep it working:

- Change only the text after each colon, inside the quotes. The names before the colon are how the code finds the text, so leave them alone.
- Keep anything in braces, like `{amount}` or `{month}`, exactly as it is. The app fills those in. You can move it around in the sentence.
- Some entries have `"one"` and `"other"` forms, like `"1 member"` and `"3 members"`. Keep both.
- Lines of an email are a list in square brackets. An empty `""` is a blank line.
- It has to stay valid JSON, so keep the quotes and commas. A quote inside the text needs a backslash: `\"`.
- No HTML in the text. Links and bold are added by the app.

The invoice email keeps Jesse's wording on purpose (`invoice_email`), and its table labels match the shared sheet. The greeting, signature, pay-to line and extra notes are settings on the Invoice rules page instead.

If something is off, the tests say so: `cd finances && node --test test/*.test.mjs` fails when a key is missing, unused or misspelled, when a `{placeholder}` is left unfilled, or when English sneaks back into the code.
