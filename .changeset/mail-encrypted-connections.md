---
"@routecraft/routecraft": minor
---

**Breaking: mail connections are encrypted before the password is sent.** With `secure: false`, `mail()` refuses to log in, for IMAP and SMTP, unless the connection was upgraded with STARTTLS: it fails with `RC5010` and sends nothing. Before, it went on in clear text when the server did not offer the upgrade. `requireTLS: false`, on an account or inline, allows that for a local test server such as Mailpit. `secure: true`, the default, is unchanged.

An IMAP server that refuses the password with a standard response code is now reported as `RC5012`, so a mail source stops at once instead of retrying it as a dropped connection.
