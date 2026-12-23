---
"@routecraft/routecraft": minor
---

Three additions to the mail adapter, for named accounts and inline options alike:

- `auth: { user, accessToken }` logs in to IMAP and SMTP with an OAuth 2.0 access token instead of a password. `accessToken` is a string, or a function that is called for every new connection. Credentials with both `pass` and `accessToken`, or neither, are refused with `RC5003`. The `auth` options are typed `MailCredentials`, which is `MailAuth` (unchanged) or the new `MailTokenAuth`.
- `requireTLS: true` on SMTP refuses to log in or send unless a `secure: false` connection was upgraded with STARTTLS. The default is unchanged.
- `readOnly: true` on a read opens the folder with IMAP `EXAMINE`, so the server refuses any change on that connection.

A mail source with a configuration fault, such as a missing host, now stops at once instead of retrying it as a dropped connection.
