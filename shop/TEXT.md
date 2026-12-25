# Editing the words in BKIA Shop

Every word people see in the shop app, from page headings and buttons to the alert and sign-in emails, lives in one file: [`src/text.json`](src/text.json). You can change any of it by hand.

1. Open `shop/src/text.json` on GitHub and press the pencil to edit.
2. Change the words between the quotes on the right. Leave the names on the left alone, because the code looks things up by those.
3. Keep every `{placeholder}` exactly as it is. The app fills it in, so `{count} open reports.` turns into `3 open reports.` You can move a placeholder around in the sentence, but don't rename it.
4. Commit it, straight to `main` or as a pull request that someone merges. Once it's on `main`, the app deploys by itself.

A few things to know:

- An entry with `"one"` and `"other"` is for counts: `"one"` is used for 1 and `"other"` for everything else.
- Emails are lists of lines. A line whose placeholder has nothing to show (no note, no photo) is left out, and `""` is a blank line.
- Keep the JSON valid: every line but the last in a group ends with a comma, and a quote inside the words needs a backslash (`\"`). If the file is broken, the deploy fails and the live site keeps the old words until it's fixed.
- Machine names, areas, notes and options come from the database, not this file. Change those on the [Admin page](https://shop.bkindustrial.art/admin).

The tests check the file: `cd shop && node --test test/*.test.mjs`. They fail if the code uses a name that isn't in the file, if the file has a name the code doesn't use, or if a page shows an unfilled `{placeholder}`.
