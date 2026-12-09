# Third-party notices

## Call recorder (cellular + VoIP)

The call-recording components reuse ideas and code from the following Apache-2.0 projects.
Their licenses are reproduced/credited as required by the Apache License 2.0.

### JemRec (com.jemcik.jemrec) — Apache-2.0
- The VoIP capture sequence in `app/src/main/assets/callrec.dex` (built from
  `tools/recsrc/Recorder.java`, `voip()` method) is adapted from JemRec's
  `shellserver/src/com/jemcik/jemrec/shell/Voip.java` (`Policy.register()` / `sink()`):
  a dynamic `AudioMixingRule` for `USAGE_VOICE_COMMUNICATION` with
  `voiceCommunicationCaptureAllowed(true)`, an `AudioMix` with `ROUTE_FLAG_LOOP_BACK_RENDER`,
  registered via `AudioManager.registerAudioPolicyStatic`, read through `createAudioRecordSink`.
- Source: https://f-droid.org/packages/com.jemcik.jemrec/ (repository linked from its F-Droid page).

### scrcpy (com.genymobile.scrcpy) — Apache-2.0
- The playback-capture pattern (`AudioPlaybackCapture.java`) and the `ActivityThread` system-context
  approach that JemRec builds on originate in scrcpy (Genymobile).
- Source: https://github.com/Genymobile/scrcpy

### libadb-android (io.github.muntashirakon.adb) — Apache-2.0
- `app/src/main/java/com/example/familysafety/callrec/AdbConnManager.java` is adapted from the
  libadb-android sample `AdbConnectionManager`.
- Source: https://github.com/MuntashirAkon/libadb-android

The Apache License 2.0 full text is available at https://www.apache.org/licenses/LICENSE-2.0 .
Only mechanism/approach and small adapted snippets are reused; attribution is retained in-source.
