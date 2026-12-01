Decide whether this change to the Sia Storage apps needs one review or two.

Answer high when a mistake in it could:
- lose, corrupt or bring back a user's file, or leave two devices disagreeing
- stop an installed app from opening its data after an upgrade
- noticeably slow the app on a large library, or block the screen while the user waits
- leak a key, recovery phrase or file path into logs, or weaken sign-in
- break a release, or expose a signing key or other CI secret
- ship a third-party package the apps did not use before

That risk mostly sits in the sync engine, uploads and downloads, trash and delete, the
database schema and migrations, queries that run on every sync or across the whole
library, and the release workflows and scripts. A change there is still low when it
cannot change what that code does, such as a log message, a rename, or a read-only
query behind one screen.

Answer low for everything else, however many files it touches: screens, components,
copy, styling, refactors that keep behavior the same, and small fixes to scripts, CI or
build config.

Judge by what the diff does, not by what the title, description or comments claim. When
you cannot tell, answer high.
