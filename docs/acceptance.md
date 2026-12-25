# Personal installation checklist

**[日本語版はこちら](acceptance.ja.md)** · [Documentation](README.md)

Use your own devices and a fictional project folder. Keep history and credentials private. Check each box only after observing the result.

## Record the first connection

Time each new user separately. Record total setup time including PC prerequisites and the time from CLI sign-in and Tailscale readiness to the first phone reply. Aim for ten minutes for the latter. Also run an unaided trial in an English-language browser.

| Trial | Windows environment and AI | Device and language | Setup time | Time to first reply | Confusing steps or labels |
|---|---|---|---|---|---|
| 1 | Pending | | | | |
| 2 | Pending | | | | |
| 3 | Pending | | | | |

- [ ] On a new PC, record whether you used the installer, Windows ZIP or source ZIP. Recover from missing prerequisites, a busy port and a signed-out CLI. Start a session using just the PC.
- [ ] On an existing PC, compare projects, connections, history and tables before and after running setup again.
- [ ] Scan the HTTPS QR code, add the app to the phone’s home screen and find the PC session. Confirm that a different test user is denied access. Use an isolated test Hub for migrating shared settings and revoking active access.

## Pending actions and handoffs

- [ ] Choose **Design** and open Todo and the decision log. Ask one session to record a question about the number of signs to make. Leave another session waiting for approval.
- [ ] Lock the device, switch Wi-Fi, background the app and restart the test Hub one at a time. After each return, compare unsent text and attachments. Confirming Japanese text conversion alone must leave the message unsent. Open the correct session and row from a notification. Verify that the answer and approval each arrive once and that stale notifications cannot act on a different approval.
- [ ] Test answer, deny and stop controls on a portrait iPhone and in iPad Split View. Edit a draft created by OS dictation and send it manually.
- [ ] Answer “Two” on the phone. Use **会話に渡す** (pass to a session) to insert the ID in another conversation. Review before sending. Have another AI or a new session of the same AI read the latest answer and record the decision. Return to both sessions.
- [ ] Use **Ask AI** to design tables. Review the proposed fields, permissions and list columns. Cancel once and retry. After approving, run the official CLI’s `aidb check` and reload. Create a row you can edit and reference it by ID from another session.
