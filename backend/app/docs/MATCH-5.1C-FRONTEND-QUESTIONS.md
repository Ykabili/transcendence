# Frontend questions for match live progress

The frontend answers and remaining question for step 5.1c:

1. **Input behavior:** When a wrong character is typed, should the input stay
   blocked until Backspace? The backend currently makes the first deletion clear
   the wrong character; a second deletion removes accepted text.
   **Answer:** Any wrong character counts as a mistake and blocks progress until
   Backspace clears it. Then the player can continue with the correct character.


2. **Word deletion:** Does Ctrl+Backspace remove whitespace and the previous
   word, matching the frontend input behavior?
   **Answer:** Yes.

3. **Ranking:** For equal finish times, fewer mistakes ranks first, then higher
   accuracy, then a random tie-break. Players who miss the ten-second reconnect
   window rank last. Players who reach the deadline without finishing are
   ordered by progress, then user ID.

4. **Socket integration:** Does the frontend consume the `race:progress`
   acknowledgement as its authoritative input state, and handle `race:state`
   and `race:results` using the payloads in
   [`MATCH-SOCKET-CONTRACT.md`](./MATCH-SOCKET-CONTRACT.md)?
   **Answer:** Yes. The frontend handles the progress acknowledgement,
   `race:state`, and `race:results` payloads described in the contract.


5. **Backend restart:** If the backend restarts during a race, accepted typing
   is currently lost because live input is held in memory. Is it acceptable to
   abort/restart that race, or does the frontend expect the race to resume?
   **Answer:** Abort the current race and restart; do not restore accepted
   typing. The backend marks active persisted matches as aborted on startup.

