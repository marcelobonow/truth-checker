# Communication

- Writes and communicates in Brazilian Portuguese by default; expects responses in Portuguese. Confidence: 0.8
- Code-switches to English, especially in terse, direct follow-ups when pushing back or restating a demand; mirror the language of the latest message rather than assuming Portuguese. Confidence: 0.5
- Wants code reviews grouped by severity (real bugs, risks, simplifications, coverage), opening with a one-line baseline, and each finding compressed to one line: **file/function** in bold followed by the concrete consequence; full details belong in a separate document. Has no expectation of Portuguese for reviews — Portuguese or English is fine, generally mirroring the language of the user's message (use English if easier). Confidence: 0.85
- Wants the shortest possible handoff: when a raw artifact (e.g., a public key) answers the question, asks for just that artifact and prefers to run the verification himself rather than have the agent do it end-to-end. Confidence: 0.5
- For Discord announcements/changelogs, wants a concise summary in Discord-message format that lists only new features and excludes bug fixes. Confidence: 0.65
- For the Discord bot's feedback, wants minimal progress signals: no 👀/⏳ progress reactions on the user's message — an editable ⏳ placeholder message edited with the reply, plus only a terminal ✅ reaction so the user knows the bot responded (an edited message doesn't notify). Confidence: 0.8
