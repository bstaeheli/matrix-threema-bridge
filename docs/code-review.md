# Code-Review: matrix-threema-bridge

- **Datum:** 2026-06-02
- **Reviewter Stand:** `main` @ `08a42d4`
- **Methode:** Vier sequentielle Passes (Sicherheit → Korrektheit & Stabilität → Wartbarkeit & Qualität → Architektur & Design). Jeder Befund ist mit `Datei:Zeile` verankert; Stellen wurden tatsächlich geöffnet.
- **Tiefe:** **Review-only — es wird kein Quellcode geändert.** Dieser Bericht ist der einzige Schreibvorgang. Findings + konkrete Fix-Empfehlungen dienen als priorisiertes Backlog für eine spätere, separate Umsetzungsphase.

## Scope

- **In Scope (First-Party):** `apps/bridge/src/**`, `apps/bridge/test/**`, `Dockerfile` + `docker/`, `deploy/ansible/**`, `.forgejo/workflows/**`, Config-/Workspace-Dateien.
- **Out of Scope:** `vendor/threema-desktop` (Git-Submodule, Upstream third-party). Nur die *Schnittstelle*, die die Bridge nutzt (Kopplung/Drift), wird betrachtet — nicht der Upstream-Code selbst.

## Severity-Definitionen

| Severity | Bedeutung |
|---|---|
| **Critical** | Direkt ausnutzbar, hoher Schaden (z. B. Daten-Leak über Nutzergrenzen, RCE). Sofort beheben. |
| **High** | Ernste Schwäche, unter realistischen Umständen ausnutzbar/fehlerhaft. Vor Produktion beheben. |
| **Medium** | Relevantes Risiko/Defekt mit Einschränkungen oder Voraussetzungen. Einplanen. |
| **Low** | Geringe Auswirkung oder latent (derzeit nicht erreichbar). Aufräumen. |
| **Info** | Beobachtung/Härtungshinweis, kein konkreter Defekt. |

## Summary

| Schwerpunkt | Critical | High | Medium | Low | Info | Σ |
|---|---|---|---|---|---|---|
| Sicherheit (SEC) | 0 | 2 | 3 | 3 | 1 | 9 |
| Korrektheit & Stabilität (COR) | 0 | 1 | 4 | 2 | 0 | 7 |
| Wartbarkeit & Qualität (QUA) | 0 | 0 | 2 | 3 | 0 | 5 |
| Architektur & Design (ARC) | 0 | 1 | 4 | 2 | 0 | 7 |
| **Σ** | **0** | **4** | **13** | **10** | **1** | **28** |

> Keine Critical-Findings. Die 4 High-Punkte sind 3 Konfigurations-/Fail-open-Schwächen (SEC) und ein Lifecycle-Designdefekt (COR-01/ARC-01, derselbe Wurzelgrund). Das Kern-Isolationsmodell auf Inhaltsebene ist solide.

---

## Pass 1 — Sicherheit

### [SEC-01] Zugangskontrolle ist „fail-open" bei fehlender/leerer `allowed_users`            Severity: High

- **Datei:** `apps/bridge/src/config.ts:66-77`; Default-Matcher in `apps/bridge/src/matrix/MatrixAppServiceRuntime.ts` (`isAllowedUser` ~Zeile 64/81)
- **Befund:** `createAllowedUserMatcher` liefert `() => true`, wenn die Pattern-Liste `undefined` **oder leer** ist. Fehlt der Block `bridge.allowed_users` in der Config (oder wird er versehentlich leer gerendert), erlaubt die Bridge **jeden** Matrix-Nutzer.
- **Auswirkung:** Bei weggelassener/leerer Allowlist kann jeder beliebige (auch föderierte) Matrix-Account die Bridge ansprechen, ein Threema-Pairing starten und Ressourcen/Sessions anlegen. Die Beispiel- und Ansible-Configs setzen `allowed_users` zwar (z. B. `@*:domain`), aber das Weglassen scheitert **still** offen statt geschlossen.
- **Empfehlung:** Fail-closed: leere/undefinierte Liste → **deny all**. Ein offener Betrieb sollte einen expliziten Wildcard (`@*:domain`) erfordern, niemals das Fehlen der Einstellung. Optional beim Start eine Warnung loggen, wenn ein Wildcard aktiv ist.

### [SEC-02] Globales, geteiltes Key-Storage-Passwort mit Leer-Fallback            Severity: High

- **Datei:** `apps/bridge/src/main.ts:249` und `apps/bridge/src/main.ts:329` — `process.env.THREEMA_KEY_STORAGE_PASSWORD ?? ""`
- **Befund:** Das Passwort für die Threema-Keystorage **aller** Nutzer kommt aus einer einzigen Umgebungsvariable; ist sie nicht gesetzt, wird der **leere String** verwendet. Die Argon2-Ableitung über ein leeres Passwort macht die Keystorage praktisch ungeschützt.
- **Auswirkung:** (1) Ein einziges kompromittiertes Secret entsperrt die Threema-Identitäten **sämtlicher** Bridge-Nutzer — das untergräbt die ansonsten saubere Pro-Nutzer-Isolation genau beim sensibelsten Material (private Threema-Keys). (2) Ohne gesetzte Variable liegen die Identitäten effektiv **unverschlüsselt** at-rest im Profilverzeichnis.
- **Empfehlung:** Pro Login ein zufälliges Secret erzeugen und sicher ablegen (DB-Spalte/Secret-Store), statt eines globalen Werts. Beim leeren Passwort den Start **verweigern** oder zumindest laut warnen; niemals auf `""` defaulten.

### [SEC-03] `registration.yaml` mit AS/HS-Token wird host-weltlesbar geschrieben (0644)            Severity: High

- **Datei:** `deploy/ansible/roles/matrix-threema-bridge/tasks/setup_install.yml:32` (mode `0644`); Template `deploy/ansible/roles/matrix-threema-bridge/templates/registration.yaml.j2:9-10` bettet `as_token`/`hs_token` ein
- **Befund:** Die `registration.yaml` enthält naturgemäß `as_token` und `hs_token`, wird aber mit Modus `0644` (weltlesbar) auf den Host geschrieben — während die `config.yaml` korrekt `0640` erhält (`setup_install.yml:21`).
- **Auswirkung:** Jeder lokale Account auf dem Host kann die AppService-Tokens lesen. Mit dem `as_token` lässt sich die Bridge vollständig impersonieren (Nachrichten als beliebiger Ghost senden, Events lesen); der `hs_token` erlaubt das Fälschen von Homeserver→AS-Transaktionen.
- **Empfehlung:** Modus auf `0640` (oder `0600`) setzen, Eigentümer = Bridge-uid (1000), analog zur `config.yaml`.

### [SEC-04] AppService-Namespace-Regex zu breit / nicht domain-verankert            Severity: Medium

- **Datei:** `apps/bridge/src/matrix/MatrixAppServiceRegistration.ts:46-47`; gespiegelt in `deploy/ansible/roles/matrix-threema-bridge/templates/registration.yaml.j2:15-18`
- **Befund:** Die User-Namespaces lauten `@threema_.*` (exclusive) und `@<senderLocalpart>:.*` (non-exclusive). Beide sind weder auf die Homeserver-Domain noch am Ende verankert (`$` fehlt). `@threema_.*` beansprucht damit `@threema_*`-Localparts auf **allen** Domains.
- **Auswirkung:** Über-Beanspruchung: Der exklusive Anspruch ist nicht auf den lokalen HS begrenzt und kann mit anderen Bridges kollidieren; unverankerte `.*`-Muster matchen mehr als beabsichtigt. In der Praxis routet Synapse zwar nur für die eigene Domain, der Registrierungseintrag ist aber dennoch zu weit und semantisch falsch.
- **Empfehlung:** Auf Domain und Ende verankern, z. B. `@threema_.*:your\.domain$` (Domain escapen). Generator (`createMatrixAppServiceRegistration`) und Ansible-Template gemeinsam anpassen; Domain als Option durchreichen.

### [SEC-05] Logging im Headless-Runtime umgeht die Pino-Redaction            Severity: Medium

- **Datei:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` — u. a. Blob-URL-Log `:309`, DGID-Capture/Log `:805-816`, Device-IDs `:793-799`, diverse `console.info/debug/warn` im Virtual-Source
- **Befund:** Der gebündelte Headless-Runtime nutzt durchgängig `console.*`. Diese Ausgaben laufen **nicht** durch die in `main.ts:52-68` definierte Pino-Redaction-Allowlist. Geloggt werden u. a. die DGID (64-stelliger Hex-Device-Group-Identifier), Device-IDs, (teil-)maskierte Blob-URLs und Kontakt-Identitäten.
- **Auswirkung:** Sensible Identifier landen unabhängig von der Redaction-Konfiguration auf stdout; in `format: json`-Produktionslogs werden sie persistiert und sind aggregierbar. Schwächt die Vertraulichkeit der Geräte-/Identitätsmetadaten.
- **Empfehlung:** Runtime-Logging über die ohnehin injizierte Logger-Factory bzw. eine redaction-fähige Senke leiten; DGID/Device-IDs/URLs nicht auf `info` loggen, sondern auf `debug` und/oder maskiert.

### [SEC-06] Latenter Path-Traversal in der Profilpfad-Auflösung            Severity: Low

- **Datei:** `apps/bridge/src/storage/profile-paths.ts:9` (`path.resolve(profileRoot, loginId)` ohne Containment-Check); Aufnahme caller-gelieferter `loginId` in `apps/bridge/src/storage/SqlUserLoginStore.ts:75`
- **Befund:** Der Resolver verkettet `profileRoot` mit der `loginId` ohne Prüfung, dass das Ergebnis innerhalb von `profileRoot` bleibt. `createUserLogin` akzeptiert eine optionale, von außen gelieferte `loginId`.
- **Auswirkung:** Derzeit **nicht erreichbar**: produktiv wird `loginId` via `createLoginId` als `sha256/base64url`(22 Zeichen) erzeugt (`user-logins.ts:42-44`) — der Zeichensatz `[A-Za-z0-9_-]` enthält weder `.` noch `/`. Käme künftig eine angreiferbeeinflusste `loginId` an den Resolver, würde `../` aus `profileRoot` ausbrechen.
- **Empfehlung:** `loginId`-Zeichensatz validieren und nach `path.resolve` per `path.relative(profileRoot, resolved)`-Containment-Check absichern (keine `..`-Segmente, kein absoluter Re-Root).

### [SEC-07] Dedup nur über Threema-Message-ID, nicht nutzer-/login-skopiert            Severity: Low

- **Datei:** `apps/bridge/src/storage/SqlBridgeEventStore.ts:66-72` (`hasEventForThreemaMessage` ohne `owner`/`login`-Filter); `listEvents` `:47-54` (global, unskopiert)
- **Befund:** Die Dedup-Prüfung beim Backfill (`main.ts:487`) fragt nur nach `threema_message_id`. Diese IDs sind client-seitig zufällige u64-Werte (siehe Generierung in `HeadlessBackendRuntimeLoader.ts:863-865`). `listEvents()` liefert zudem alle Events ohne Owner-Filter (aktuell nicht extern exponiert).
- **Auswirkung:** Theoretische Cross-User-Kollision einer Message-ID könnte eine legitime eingehende Nachricht eines **anderen** Nutzers unterdrücken. Geringe Wahrscheinlichkeit, aber eine Isolations-/Skopierungslücke; `listEvents` wäre bei künftiger Nutzung ein Daten-Leak-Pfad.
- **Empfehlung:** Dedup auf `(owner_matrix_user_id, login_id, threema_message_id)` skopieren; jede Listing-API vor Exponierung mit Owner-Filter versehen.

### [SEC-08] Unauthentifizierter Health-Endpoint gibt Versionsinfo preis            Severity: Low

- **Datei:** `apps/bridge/src/main.ts:453-459` — `/health`, `authenticate: false`, Response `{ ok: true, version: BRIDGE_VERSION }`
- **Befund:** Der Health-Check ist bewusst unauthentifiziert (sinnvoll für Liveness-Probes), gibt aber die exakte Bridge-Version zurück.
- **Auswirkung:** Unauthentifizierte Versionspreisgabe erleichtert gezielte Angriffe gegen bekannte Schwachstellen einer Version. Geringe Auswirkung.
- **Empfehlung:** In der unauthentifizierten Antwort nur `{ ok: true }` zurückgeben; Version hinter Auth legen oder ganz weglassen.

### [SEC-09] Direkter Blob-Download-Fallback nutzt Standard-TLS ohne Pinning            Severity: Info

- **Datei:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts:280-370` (`directBlobDownload`, `httpsGet` `:315`)
- **Befund:** Wenn der interne Blob-Download im Headless-Modus hängt, lädt ein Fallback den verschlüsselten Blob direkt vom Threema-Blob-Mirror per `https.get` (System-CA, kein Pinning) und entschlüsselt ihn in-memory via `tweetnacl.secretbox` (Nonce 24 Bytes, letztes Byte `1`).
- **Auswirkung:** Gering: Die Nutzlast ist Ende-zu-Ende per NaCl verschlüsselt — ein MITM auf der TLS-Schicht erhielte nur Ciphertext; der Schlüssel stammt aus dem (bereits entschlüsselten) Message-View. Positiv: Medien werden **in-memory** verarbeitet, keine Temp-Dateien. Timeouts (30 s/5 s/15 s) sind gesetzt.
- **Empfehlung:** Als bewussten Fallback dokumentieren; akzeptabel. Optional erwägen, den Fallback hinter ein Config-Flag zu legen.

### Positives / Stärken (Sicherheit)

- **Parameterisierte SQL durchgängig:** alle `Sql*Store`-Klassen nutzen `?`-Platzhalter, keine String-Konkatenation (`SqlUserLoginStore.ts`, `SqlRemoteUserStore.ts`, `SqlBridgeEventStore.ts`, `SqlPortalStore.ts`).
- **Owner-skopierte Datenmodelle:** `remote_users`, `portals`, `bridge_state` haben zusammengesetzte Primärschlüssel **inkl.** `owner_matrix_user_id` (`schema.ts:14-53`); Lese-/Schreibpfade filtern konsistent nach Owner+Login.
- **Doppelte Ownership-Durchsetzung:** Matrix→Threema-Send prüft `event.sender === portal.ownerMatrixUserId` (`AppServiceTextMessageRouter.ts:95-97`); Session-Zugriffe gehen über `#requireOwnedLogin` (`BridgeSessionManager.ts:188-194`).
- **Ghost-Localpart-Sanitisierung:** `sanitizeLocalpart` in `remote-users.ts` beschränkt auf `[a-z0-9._=-]`.
- **Echo-Schutz:** `suppressEcho` + Bot/Ghost-Sender-Filter (`MatrixAppServiceRuntime.handleMatrixEvent`), plus Outbound-Filter (`direction === 1`) im Headless-Runtime.
- **AS-Auth an Library delegiert:** `hs_token`-Verifikation eingehender Transaktionen übernimmt `matrix-appservice-bridge`.
- **Sichere Laufzeit-Artefakte:** esbuild-Runtime-Bundle wird in ein `mkdtemp`-Verzeichnis geschrieben und im `finally` wieder entfernt (`HeadlessBackendRuntimeLoader.ts:146-156`).
- **Redaction-Allowlist** für Tokens, DB-URI, `joinUri`, `qrCode.*` vorhanden (`main.ts:52-68`).
- **Infra-Härtung:** Container läuft als Non-Root (`Dockerfile:146`, `USER node`, uid 1000); keine Secrets ins Image gebacken; `validate_config.yml` erzwingt nicht-leere Tokens/DB-Passwort; `config.yaml` `0640`.

---

### [COR-01] Sessions werden nie wirklich beendet (`stop()` ist No-op) → „Duplicate connection" bei Reconnect/Neustart            Severity: High

- **Datei:** `apps/bridge/src/session/BridgeSessionManager.ts:248-250` (`UserBridgeSession.stop()` setzt nur `#status = "stopped"`); Reuse derselben Session in `:196-205` (`#getOrCreateSession`); Reconnect-Pfad `:90-94`; `start()`-Early-Return `:223-226`; Trigger in `apps/bridge/src/main.ts:234-243`. Der zugrunde liegende Client (`ThreemaBridgeClient`/`ThreemaDesktopAdapter`) hat **keine** `disconnect()`-Methode.
- **Befund:** `stop()` markiert die Session nur als gestoppt, schließt aber **weder** die Threema-Backend-Verbindung **noch** entsorgt es die geladene Identität. `reconnectSession()` ruft `stopSession()` → `startSession()`; weil dieselbe `UserBridgeSession`-Instanz im `#sessions`-Map verbleibt und wieder verwendet wird, ruft `start()` erneut `loadExistingIdentity()` auf demselben Client auf → es entsteht eine **zweite** Backend-Verbindung, während die erste noch lebt.
- **Auswirkung:** Threema lehnt die Zweitverbindung ab (`code=4112 Duplicate connection`, DESK-487). Der `onConnectionError`-Handler (`main.ts:234-243`) löst daraufhin nach 5 s **erneut** einen Reconnect aus, der wieder eine Duplicate-Connection erzeugt → **Endlos-Flap-Schleife**. Dasselbe Muster beim Neustart: Da beim Shutdown nicht sauber getrennt wird (siehe COR-07), hält der Threema-Server die alte Geräteverbindung noch, und `startStoredSessions()` läuft in dieselbe Kollision. Dies ist der in `PROJECTPLAN.md` notierte Known-Issue — hier mit Wirkkette bestätigt.
- **Empfehlung:** Eine echte `disconnect()`/`dispose()`-Operation auf dem `ThreemaBridgeClient` einführen, die den Backend-Endpoint/die Connection schließt und die WASM-/Endpoint-Ressourcen freigibt; `UserBridgeSession.stop()` muss sie **awaiten** und den Status erst danach setzen. Beim Reconnect entweder die Session aus `#sessions` entfernen und einen **frischen** Client bauen, oder den Client explizit erst trennen, bevor neu verbunden wird. Reconnect mit Backoff + Obergrenze versehen, um die Flap-Schleife zu kappen.

### [COR-02] `unhandledRejection`-Listener akkumulieren pro Identity-Load            Severity: Medium

- **Datei:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts:833-846`
- **Befund:** Jeder `loadExistingIdentity`-Aufruf registriert via `process.on('unhandledRejection', connectionErrorHandler)` einen neuen prozessweiten Handler. Dieser entfernt sich selbst **nur**, wenn die abgelehnte Rejection als Connection-Fehler erkannt wird. Bei jedem Reconnect/Reload (siehe COR-01) kommt ein weiterer Handler hinzu; nicht-passende Rejections lassen alle alten Handler installiert.
- **Auswirkung:** Listener-Leak mit `MaxListenersExceededWarning`; bei einer einzelnen passenden Rejection feuern **mehrere** stale Handler → mehrfach parallel ausgelöste Reconnects, was die Flap-Schleife aus COR-01 verstärkt.
- **Empfehlung:** Genau **einen** prozessweiten Handler registrieren (z. B. im Loader-Konstruktor), oder den vorherigen Handler vor dem Hinzufügen entfernen und die Handler-Lebensdauer an die Session koppeln (Entfernen in `stop()`).

### [COR-03] `unhandledRejection` im Hauptprozess wird verschluckt (kein Exit), inkonsistent zu `uncaughtException`            Severity: Medium

- **Datei:** `apps/bridge/src/main.ts:580-582` (nur Fatal-Log) gegenüber `:576-578` (`uncaughtException` → `process.exit(1)`)
- **Befund:** Eine unbehandelte Promise-Rejection wird lediglich geloggt; der Prozess läuft in potenziell inkonsistentem Zustand weiter. `uncaughtException` hingegen beendet den Prozess. Node beendet sich seit v15 bei `unhandledRejection` standardmäßig — hier wird das bewusst unterdrückt.
- **Auswirkung:** Nach einer unbehandelten Rejection (z. B. fehlgeschlagener DB-Write mit halbfertigem State) arbeitet die Bridge halb-defekt weiter, statt sich vom Orchestrator neu starten zu lassen — Fehler werden maskiert. Zusätzlich subtile Wechselwirkung mit dem Connection-Error-Handler (COR-02), der ebenfalls auf `unhandledRejection` lauscht.
- **Empfehlung:** Policy explizit festlegen: entweder als fatal behandeln (sauber loggen → `exit`, Restart dem Orchestrator überlassen) oder gezielt typisiert behandeln. Die Abweichung zu `uncaughtException` dokumentieren bzw. angleichen.

### [COR-04] Race bei Erstkontakt: gleichzeitige Nachrichten erzeugen doppelte Räume / verworfene Nachricht            Severity: Medium

- **Datei:** `apps/bridge/src/matrix/ThreemaIncomingTextRouter.ts:280-318` (`#ensureGhostAndPortal`) und `:320-348` (Gruppen-Variante); `createPortal` Check-then-Insert in `apps/bridge/src/storage/SqlPortalStore.ts:55-61`
- **Befund:** `#ensureGhostAndPortal` macht `getPortalByConversation` → falls leer `#createDirectPortal`. Treffen zwei Nachrichten derselben **neuen** Konversation nebenläufig ein, sehen beide „kein Portal", rufen beide `ensureDirectRoom` (→ **zwei** Matrix-Räume) und dann `createPortal`. Der zweite `createPortal` wirft `DuplicatePortalError`, der hier **nicht** abgefangen wird (anders als im Recovery-Pfad `#sendWithPortalRecovery:264-275`) → die Exception propagiert nach `main.ts` und die Nachricht wird verworfen.
- **Auswirkung:** Verwaiste Matrix-Räume (einer ohne Portal-Eintrag) und eine als Fehler geloggte, **nicht zugestellte** Nachricht. Threema liefert pro Verbindung weitgehend seriell, daher mittleres Risiko — aber Backfill (async IIFE) und Live-Dispatch laufen gleichzeitig.
- **Empfehlung:** Pro Konversation serialisieren (In-Memory-Mutex keyed auf `threemaConversationId`), **oder** `DuplicatePortalError` in `#ensureGhostAndPortal` abfangen und das Portal neu laden (wie im Recovery-Pfad bereits umgesetzt). Idealerweise den DB-Portal-Eintrag reservieren, **bevor** der Matrix-Raum erstellt wird, um verwaiste Räume zu vermeiden.

### [COR-05] Kein Dedup-Schutz auf dem Matrix→Threema-Pfad (Redelivery → Doppel-Sendung)            Severity: Medium

- **Datei:** `apps/bridge/src/matrix/AppServiceTextMessageRouter.ts:89-111`; Gegenstück mit Dedup auf Threema→Matrix: `apps/bridge/src/main.ts:487`
- **Befund:** `routeMatrixEvent` sendet zuerst an Threema und ruft **danach** `recordEvent`, prüft aber **nie**, ob `event.eventId` bereits verarbeitet wurde. Es existiert keine `hasEventForMatrixMessage`-Abfrage (im Gegensatz zum eingehenden Pfad, der `hasEventForThreemaMessage` nutzt). Die Dedup gegen Transaktions-Wiederholungen liegt allein bei `matrix-appservice-bridge`.
- **Auswirkung:** Wird ein Matrix-Event erneut zugestellt (Transaktions-Retry über einen Neustart hinweg oder ein Library-Edge-Case), wird es **erneut** an Threema gesendet (doppelte Threema-Nachricht). Risiko abhängig vom Txn-Store der Library.
- **Empfehlung:** Vor dem Senden `events` auf existierende `matrix_event_id` prüfen (z. B. neue `hasEventForMatrixMessage`-Methode) und überspringen — oder die Annahme „Library dedupliziert" explizit dokumentieren und absichern.

### [COR-06] Dedup-Fenster zwischen Backfill und Live-Dispatch ist nicht atomar            Severity: Low

- **Datei:** `apps/bridge/src/main.ts:474-547` (Backfill als `void`-IIFE, läuft parallel zum Live-`onIncomingMessage`); Dedup-Check `:487`; kein stützender Unique-Index in `apps/bridge/src/storage/schema.ts:37-45`
- **Befund:** Backfill und Live-Zustellung laufen gleichzeitig. Die Dedup ist Check-then-Route-then-Record (`hasEventForThreemaMessage` → routen → `recordEvent`) und **nicht** atomar: Eine Live-Nachricht und ihre per Backfill nachgeladene Kopie können beide den Check passieren, bevor eine von beiden `recordEvent` schreibt → doppelte Zustellung nach Matrix. `recordEvent` erfolgt zudem nur nach erfolgreichem Send; bei Send-Fehler kein Marker → nächster Backfill sendet erneut (akzeptabler Retry, aber ohne Obergrenze).
- **Auswirkung:** Seltene Duplikat-Nachrichten in Matrix beim Start. Gering.
- **Empfehlung:** Idempotenz über einen Unique-Index auf `events(owner_matrix_user_id, login_id, threema_message_id, direction)` erzwingen und `recordEvent` zur Dedup-Autorität machen (Insert-or-ignore), statt sich auf den Read-Check zu verlassen.

### [COR-07] Graceful Shutdown schließt weder HTTP-Listener noch trennt es Threema sauber            Severity: Low

- **Datei:** `apps/bridge/src/main.ts:549-568` (Shutdown-Tasks + Signal-Handler); `stopAllSessions` → `session.stop()` (No-op, siehe COR-01) in `apps/bridge/src/session/BridgeSessionManager.ts:118-125`
- **Befund:** Die Shutdown-Tasks sind `stop-threema-sessions` (ruft das No-op `stop()`) und `close-database`. Der AppService-HTTP-Listener wird nicht geschlossen, laufende Backfill-IIFEs werden weder abgewartet noch abgebrochen, und die Threema-Verbindungen werden nicht aktiv getrennt — sie sterben erst mit `process.exit(0)`.
- **Auswirkung:** Da die Geräteverbindung nicht sauber abgemeldet wird, hält der Threema-Server sie noch für eine Weile → der nächste Start kollidiert mit „Duplicate connection" bis zum serverseitigen Timeout (direkte Ursache der Wirkkette in COR-01).
- **Empfehlung:** Echtes `disconnect()` im Shutdown (siehe COR-01); HTTP-Listener schließen; in-flight Routing/Backfill verfolgen und mit beschränktem Timeout settlen, bevor `exit`.

### Positives / Stärken (Korrektheit & Stabilität)

- **Fehler-Isolation pro Nachricht:** Sowohl Live-Dispatch (`main.ts:204-228`) als auch Backfill-Schleife (`:485-540`) kapseln jede Nachricht in `try/catch` — eine fehlerhafte Nachricht killt nicht die ganze Session.
- **Stale-Portal-Recovery:** `#sendWithPortalRecovery` (`ThreemaIncomingTextRouter.ts:250-278`) erkennt `M_FORBIDDEN` (Ghost aus Raum entfernt), löscht das Portal, baut den Raum neu auf und behandelt dabei einen nebenläufigen `DuplicatePortalError` korrekt durch Re-Fetch.
- **Backfill mit Dedup + Ordering:** nutzt `hasEventForThreemaMessage` und sortiert nach `receivedAt` (`HeadlessBackendRuntimeLoader.ts:574`).
- **Echo-Schutz auf beiden Ebenen:** Outbound-Filter `direction === 1` im Runtime + Bot/Ghost-Sender-Filter im `MatrixAppServiceRuntime`.
- **Shutdown-Framework:** `GracefulShutdown` führt Tasks in umgekehrter Reihenfolge aus, fängt Fehler je Task einzeln und verhindert das Hinzufügen nach Start (`GracefulShutdown.ts`).
- **Signal-Abdeckung:** `SIGTERM`/`SIGINT`/`SIGABRT` werden behandelt; `uncaughtException` führt zum sauberen Exit.

---

**Teststand (geerdet):** `pnpm test:bridge` → **105 Tests, 104 pass / 0 fail / 1 skipped**; `pnpm build:bridge` (`tsc --noEmit`-äquivalent) sauber. 25 Testdateien unter `apps/bridge/test/`.

### [QUA-01] Kein Linter/Formatter im First-Party-Workspace            Severity: Medium

- **Datei:** keine `eslint.config.*` / `.eslintrc*` / `.prettierrc*` im First-Party-Baum vorhanden; `package.json` (root) und `apps/bridge/package.json:9-13` haben **keine** `lint`/`format`-Scripts; CI (`.forgejo/workflows/docker.yml`) führt nur `build:bridge` + `test:bridge` aus (Zeilen 72/75), keinen Lint-Schritt
- **Befund:** Es gibt keine automatisierte Stil-/Korrektheits-Prüfung. Gerade bei den im Code häufigen `void promise.catch(...)`-Mustern und prozessweiten `process.on(...)`-Lifecycles würde ein typ-bewusstes Lint-Setup echte Bugs fangen.
- **Auswirkung:** Klassen von Defekten bleiben unentdeckt — z. B. `no-floating-promises`/`no-misused-promises` hätte den Listener-Leak aus **COR-02** und den toten Export aus **QUA-02** markiert; `require-await`/`no-unused-vars` halten den Code konsistent. Stil-Drift muss manuell im Review aufgefangen werden.
- **Empfehlung:** ESLint (typescript-eslint, typed) + Prettier mit korrektheitsfokussiertem Regelsatz (`no-floating-promises`, `no-misused-promises`, `require-await`, `no-unused-vars`, `consistent-type-imports`) einführen, `lint`-Script ergänzen und als CI-Schritt vor `test` verdrahten.

### [QUA-02] Toter Export `toMatrixTextMessageEvent` mit divergierender Semantik            Severity: Low

- **Datei:** `apps/bridge/src/matrix/MatrixAppServiceRuntime.ts:335-349`
- **Befund:** Die Funktion ist exportiert, wird aber weder in `src/` noch in `test/` referenziert (nur die eigene Definition + kompiliertes `dist/`). Zudem **verwirft** sie die Medienfelder (`url`/`filename`/`info`) und weicht damit vom Live-Pfad ab (`handleMatrixEvent:113-124`, der diese Felder durchreicht).
- **Auswirkung:** Toter Code; schlimmer noch eine **Falle**: würde jemand diesen „Mapper" künftig verdrahten, gingen Medien-Nachrichten still verloren.
- **Empfehlung:** Entfernen — oder, falls als kanonischer Mapper gedacht, in `handleMatrixEvent` tatsächlich verwenden **und** die Medienfelder ergänzen. (Ein Linter, QUA-01, würde den ungenutzten Export melden.)

### [QUA-03] Zwei parallele Logging-Systeme: `console.*` neben Pino            Severity: Low

- **Datei:** `apps/bridge/src/threema/HeadlessBackendPrimitives.ts:70-74` sowie der Inline-Runtime-Quelltext in `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (`createLoggerFactory`, diverse `console.*`)
- **Befund:** Der Backend-/Runtime-Layer baut `console`-basierte Logger, die die zentrale Pino-Instanz (Levels, `format: json`, Redaction-Allowlist aus `main.ts:46-69`) umgehen. Es koexistieren zwei Logging-Wege; in Produktion (`format: json`) wird nur Pino sauber strukturiert.
- **Auswirkung:** Inkonsistente Logs (unstrukturierte `console`-Zeilen mischen sich in den JSON-Stream), uneinheitliche Level-Steuerung. Die Sicherheitsfacette (Redaction-Bypass) ist als **SEC-05** erfasst.
- **Empfehlung:** Backend-/Runtime-Logging über einen injizierten Pino-Child bzw. einen dünnen Adapter leiten, sodass Levels, JSON-Format und Redaction einheitlich greifen.

### [QUA-04] tsconfig könnte strenger sein            Severity: Low

- **Datei:** `tsconfig.base.json`
- **Befund:** `strict: true` und `noUncheckedIndexedAccess: true` sind aktiv (gut). Es fehlen jedoch `noImplicitOverride`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch` und `exactOptionalPropertyTypes`. Bei den vielen `#private`-Klassenhierarchien und optional-lastigen Interfaces brächten diese zusätzliche Sicherheit.
- **Auswirkung:** Gering — entgangene Compile-Zeit-Checks (ungenutzte Symbole, vergessene `override`-Marker, Switch-Fallthrough).
- **Empfehlung:** Mindestens `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals`/`noUnusedParameters` aktivieren. `exactOptionalPropertyTypes` erfordert vermutlich kleinere Anpassungen (der Code nutzt durchgängig `?:` + `?? undefined`-Muster) — separat einführen.

### [QUA-05] Sehr große Module / als String eingebetteter Runtime-Code            Severity: Medium

- **Datei:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (1181 Zeilen, davon ein ~850-Zeilen-JS-Template als String in `createVirtualRuntimeSource:200-1052`); `apps/bridge/src/main.ts` (612 Zeilen)
- **Befund:** Der fragilste Teil — der in den Upstream-Backend gebündelte Headless-Runtime — liegt als **String-Literal** vor: keine Typprüfung, kein Lint, kein Unit-Test auf seinen Inhalt. `main.ts` vermischt Config-Wiring, Live-Dispatch, Backfill und Shutdown in einer Funktion.
- **Auswirkung:** Schlechte Testbarkeit/Wartbarkeit genau dort, wo die Upstream-Kopplung am brüchigsten ist; Refactorings am Runtime-String sind ungeschützt.
- **Empfehlung:** Den Runtime-Quelltext in eine echte `.ts/.mts`-Datei auslagern und als esbuild-Entrypoint bündeln (statt Inline-String) → Typprüfung + Lint + Unit-Tests werden möglich; `main.ts` in Bootstrap-/Wiring-Module zerlegen. (Architektur-Vertiefung in Pass 4.)

### Positives / Stärken (Wartbarkeit & Qualität)

- **Durchdachte Test-Suite:** nativer Node-Test-Runner via `tsx`, 25 Testdateien, 104/105 grün. Besonders stark: gezielte **Contract-/Inventory-Tests gegen Upstream-Drift** (`headless-backend-contract-inventory`, `headless-backend-factory-inventory`, `upstream-desktop-dependency-setup`) — sie erkennen Brüche der vendor-Schnittstelle früh.
- **Strikte Compiler-Basis:** `strict: true` + `noUncheckedIndexedAccess`; Zod-Validierung der Config; konsequente `#private`-Felder und benannte Error-Klassen (`MatrixEventOwnershipError`, `DuplicatePortalError`, …).
- **Testbare Extraktionen:** `createMatrixAppServiceBridgeOptions` wird separat getestet (`matrix-appservice-runtime.test.ts:653`); reine Hilfsfunktionen (`formatGhostDisplayName`, `normalizeMimeType`, `mediaMsgtype`) sind gut isoliert.
- **Kaum Schuldenmarker im Code:** praktisch keine echten `TODO`/`FIXME`/`HACK` (die drei Treffer sind `XXXXXXXX`-Platzhaltertext) — der Backlog wird bewusst in `PROJECTPLAN.md` geführt.
- **CI vorhanden:** `build:bridge` + `test:bridge` bei jedem Push/PR; Image-Build nur bei Tags (`.forgejo/workflows/docker.yml`).

---

### [ARC-01] `ThreemaBridgeClient`-Vertrag bietet keinen Teardown            Severity: High

- **Datei:** `apps/bridge/src/threema/ThreemaBridgeClient.ts:1-8` (Interface ohne `disconnect`/`dispose`/`stop`); `LoadedThreemaIdentity:57-70` exponiert nur Send/Backfill, keinen Close-Handle. Die im Runtime erzeugte Verbindung (`Backend.createFromKeyStorage` → `backendEndpoint`/`connectionManager` in `HeadlessBackendRuntimeLoader.ts:818-825`) wird nie in entsorgbarer Form nach außen gereicht.
- **Befund:** Die zentrale Abstraktion kennt kein „Verbindung schließen". Damit **kann** keine darüberliegende Schicht (`ThreemaDesktopAdapter`, `UserBridgeSession`, `BridgeSessionManager`) sauber trennen.
- **Auswirkung:** Design-Ursache des „Duplicate connection"-Defekts (**COR-01/02/07**). Der No-op `stop()` ist nur das Symptom — die Wurzel ist der fehlende Teardown im Vertrag.
- **Empfehlung:** Interface um `disconnect()` (bzw. `[Symbol.asyncDispose]`) erweitern; einen echten Teardown-Handle vom Headless-Runtime durch `LoadedThreemaIdentity` → `ThreemaDesktopAdapter` → `UserBridgeSession.stop()` fädeln. Dies ist der ermöglichende Refactor für COR-01. (In `PROJECTPLAN.md:165-170` als Known Limitation dokumentiert.)

### [ARC-02] Upstream-Kopplung via Laufzeit-esbuild-Bundling ist strukturell fragil            Severity: Medium

- **Datei:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (Alias-Bundling, Inline-Runtime), `apps/bridge/src/threema/DesktopBackendBuildWiring.ts:77-85` (handgepflegte ~7 Alias-Pfade in `apps/desktop/src`), `:30-74` (handgespiegeltes `import.meta.env`)
- **Befund:** Der Backend wird zur Laufzeit aus dem Vendor-Tree gebündelt; der ~850-Zeilen-Inline-Runtime greift tief in Upstream-Interna (`handle.model.contacts`, `viewModel.conversation`, `message.controller.sender`, numerische `ReceiverType`-Konstanten `0`/`2`, `direction === 1`, Notification-`tag`-Formate). Jeder Upstream-Refactor kann das **still** brechen.
- **Auswirkung:** Hohe Wartungskosten bei Vendor-Bumps; der tiefe Zugriff auf private Model-APIs ist das strukturelle Kernrisiko des Projekts.
- **Empfehlung:** Die vorhandenen Drift-Stolperdrähte beibehalten/ausbauen (Inventory-/Contract-Tests, Build-Zeit-Guards, die bei unaufgelösten Aliassen/`import.meta.env`-Keys werfen — `HeadlessBackendRuntimeLoader.ts:139-144`); den Vendor-Submodule-Commit explizit pinnen und Bumps an einen grünen Inventory-Lauf koppeln; Inline-Runtime aus dem String lösen (siehe **QUA-05**), damit dieser Layer typgeprüft ist.

### [ARC-03] Ghost-Matrix-IDs sind nicht pro Owner namespaced (geteilte Ghosts)            Severity: Medium

- **Datei:** `apps/bridge/src/storage/remote-users.ts:63-64` (`createGhostMatrixUserId(threemaIdentity, homeserverDomain)` ohne Owner); globaler Profil-Set in `apps/bridge/src/matrix/MatrixAppServiceRuntime.ts:285-288` (`ensureGhostProfile` → `intent.setDisplayName`)
- **Befund:** Die Ghost-Localpart enthält **nur** die Threema-Identität, nicht den Owner. Zwei Matrix-Owner mit demselben Threema-Kontakt teilen sich **ein** Ghost-Matrix-Konto; dessen Display-Name wird global gesetzt — der Name von Owner A überschreibt den von Owner B.
- **Auswirkung:** Portale isolieren **Inhalt/Konversationen** sauber (eigene Räume, owner-skopierte PKs), aber das Ghost-**Profil** (Name, künftig Avatar) ist global → Cross-Owner-Metadaten-Bleed; derselbe Ghost ist Mitglied in den DM-Räumen mehrerer Owner. Für Self-Host/Familie akzeptabel, für echten Multi-Tenant-Betrieb eine reale Isolationslücke.
- **Empfehlung:** Ghost-Localpart pro Owner namespacen (z. B. Kurz-Hash von `ownerMatrixUserId`/`loginId` einweben), wenn Multi-Tenant-Isolation gefordert ist. Die `remote_users`-Tabelle ist bereits owner-keyed, die Mapping-Schicht also vorbereitet. (Known Limitation, `PROJECTPLAN.md:158-159`.)

### [ARC-04] Schema-Verwaltung nur über `CREATE TABLE IF NOT EXISTS`, keine Migrationen/Versionierung            Severity: Medium

- **Datei:** `apps/bridge/src/storage/schema.ts:3-58` (rein `IF NOT EXISTS`-DDL); `SqliteBridgeDatabase.migrate` (`SqliteBridgeDatabase.ts:24-28`), `PostgresBridgeDatabase.migrate` (`PostgresBridgeDatabase.ts:28-32`)
- **Befund:** `migrate()` führt nur `CREATE TABLE/INDEX IF NOT EXISTS` aus. Es gibt kein `schema_version`, keinen `ALTER`-Pfad. Eine neue Spalte auf einer bestehenden Deployment-DB wird **nicht** angewandt (`IF NOT EXISTS` ist ein No-op auf der existierenden Tabelle).
- **Auswirkung:** Künftige Schema-Evolution erfordert manuellen DB-Eingriff oder riskiert Datenverlust — heikel für einen persistenten Multi-User-Store.
- **Empfehlung:** Einen versionierten, forward-only Migration-Runner einführen (eine `schema_version` in der bereits vorhandenen `bridge_state`-Tabelle oder eine dedizierte `migrations`-Tabelle). `SqlExecutor` ist die saubere Naht dafür.

### [ARC-05] DB-Schicht ohne Connection-Pool, Auto-Reconnect und Transaktionen            Severity: Low

- **Datei:** `apps/bridge/src/storage/PostgresBridgeDatabase.ts:16-25` (einzelner `pg.Client`, kein `Pool`); `apps/bridge/src/storage/sql.ts:4-8` (`SqlExecutor` nur `run`/`get`/`all`, kein `begin`/`commit`)
- **Befund:** Postgres läuft über **eine** Client-Verbindung: alle Queries serialisieren darauf, und ein Verbindungsabbruch hat **keinen** Auto-Reconnect → DB-Operationen scheitern bis zum Prozess-Neustart. Mangels Transaktions-API können Check-then-Insert-Abläufe (`createPortal`, `recordEvent`) nicht atomar sein (stützt **COR-04/COR-06**).
- **Auswirkung:** Durchsatz-Decke + Single-Point-of-Failure auf der PG-Verbindung; nicht-atomare Mehrschritt-Writes. Bei aktueller Self-Host-Skala gering.
- **Empfehlung:** `pg.Pool` mit Health/Reconnect verwenden; `SqlExecutor` um ein optionales `transaction(fn)` erweitern und die Check-then-Insert-Pfade darin kapseln.

### [ARC-06] TLS-Cert-Pinning im Headless-Build deaktiviert            Severity: Medium

- **Datei:** `apps/bridge/src/threema/DesktopBackendBuildWiring.ts:65` — `TLS_CERTIFICATE_PINS: []`
- **Befund:** Das Headless-Wiring leert die Pin-Liste, die Upstream-Threema-Desktop ausliefert. Der CSP-Chat-Layer behält zwar seinen statischen `CHAT_SERVER_KEY` (`:105-110`/`:122-127`, E2E-Authentisierung unabhängig von TLS), aber Directory-/Blob-/Safe-/Rendezvous-Verkehr über HTTPS/WSS verlässt sich nur noch auf System-CA-TLS.
- **Auswirkung:** Ein TLS-MITM (rogue CA) könnte Nicht-CSP-Verkehr beobachten/umleiten (Directory-Lookups, Blob-Fetches); Chat-Payloads bleiben Ende-zu-Ende verschlüsselt und serverauthentisiert. Netto: geschwächte Transport-Härtung gegenüber Upstream, überwiegend Metadaten-Exposition. Querverweis **SEC-09**.
- **Empfehlung:** Die öffentlichen Upstream-Pins ins Headless-Wiring übernehmen — oder die Entpinnung als bewusste Abwägung dokumentieren.

### [ARC-07] Gruppen-Rooms mit unvollständiger Mitgliedschaft            Severity: Low

- **Datei:** `apps/bridge/src/matrix/ThreemaIncomingTextRouter.ts:371-385` (`#createGroupPortal` erstellt Raum, keine Mitglieder-Reconciliation)
- **Befund:** Gruppen-Portale enthalten nur Owner + Bot + Ghosts bereits gesehener Sender; Joins/Leaves, Name- und Avatar-Sync fehlen.
- **Auswirkung:** Gruppen-Räume wirken in Matrix unvollständig, bis jedes Mitglied einmal schreibt. Kosmetisch/Funktionslücke.
- **Empfehlung:** Mitgliedschaft bei Portal-Erstellung aus dem Gruppen-Model abgleichen (Ghosts aller Mitglieder einladen). In `PROJECTPLAN.md:161` als Known Limitation und in der Roadmap geplant.

### Positives / Stärken (Architektur & Design)

- **Saubere Ports-&-Adapters-Naht:** `ThreemaBridgeClient`-Interface + `ThreemaDesktopAdapter` + `HeadlessThreemaBackendHost` + `HeadlessBackendRuntimeLoader` sind klar geschichtet und injiziert; echte In-Memory-Test-Doubles (`InMemoryUserLoginStore`, `InMemoryRemoteUserStore`) belegen, dass die Nähte tragen.
- **Aufgeräumte DB-Dialekt-Abstraktion:** ein einziger `SqlExecutor`, dialekt-neutrale `?`-Platzhalter mit PG-Übersetzung (`toPostgresSql`), gemeinsames DDL; die Stores hängen nur an `SqlExecutor` — leichtgewichtig und testbar.
- **Solides Multi-Tenant-Fundament auf der Inhaltsebene:** owner-/login-skopiertes Datenmodell mit zusammengesetzten PKs isoliert Konversationen korrekt.
- **Starke Upstream-Drift-Verteidigung:** Build-Zeit-Guards (werfen bei unaufgelöstem Alias/`import.meta.env`-Key) plus die Inventory-/Contract-Test-Suite als Tripwire.
- **Korrekt durchgereichte Konfiguration:** `threema.environment` fließt verifiziert von der Config über `HeadlessThreemaBackendHost` bis ins Build-Wiring (`main.ts:154` → `DesktopBackendBuildWiring`), inkl. environmentspezifischer Server-URLs/Keys.

---

## Priorisiertes Fix-Backlog

Empfehlung zur Reihenfolge (Review-only — Umsetzung ist ein separater Schritt). Gruppiert nach Aufwand/Wirkung, nicht streng nach Severity.

### Tier 1 — Vor Produktion / Multi-Tenant-Betrieb (Quick Wins mit hoher Wirkung)

1. **SEC-01** — `allowed_users` fail-closed machen (leere/fehlende Liste → deny all). *Kleiner Patch, schließt eine offene Tür.*
2. **SEC-03** — `registration.yaml` mit `0640`/`0600` schreiben (Ansible). *Einzeiler, schützt AS/HS-Token.*
3. **SEC-02** — Leeres Key-Storage-Passwort beim Start ablehnen; mittelfristig auf Pro-Login-Secret umstellen. *Sofort: Fail-fast; danach Isolations-Refactor.*
4. **SEC-08** — Version aus unauth. `/health` entfernen. *Trivial.*

### Tier 2 — Lifecycle-Refactor (löst den dominierenden Stabilitätsdefekt)

5. **ARC-01 + COR-01** — Teardown in den `ThreemaBridgeClient`-Vertrag aufnehmen und vom Runtime bis `UserBridgeSession.stop()` durchfädeln. *Ein zusammenhängender Refactor.*
6. **COR-07** — Echtes `disconnect()` in den Graceful-Shutdown einhängen; HTTP-Listener schließen; in-flight Backfill settlen.
7. **COR-02** — `unhandledRejection`-Handler im Runtime auf genau einen reduzieren (Lifecycle an Session koppeln).
8. **COR-03** — Policy für `unhandledRejection` im Main entscheiden (fatal vs. typisiert behandeln) — konsistent zu `uncaughtException`.

   *→ Punkte 5–8 gemeinsam beenden die „Duplicate connection"-Flap-Schleife.*

### Tier 3 — Korrektheits-Härtung (Dedup & Races)

9. **COR-04** — Erstkontakt-Race entschärfen: `DuplicatePortalError` in `#ensureGhostAndPortal` abfangen + re-fetch (oder Per-Conversation-Mutex); Portal-Reservierung vor Raum-Erstellung.
10. **COR-05 / COR-06** — Idempotenz über Unique-Index auf `events(owner, login, threema_message_id, direction)`; Dedup auch auf dem Matrix→Threema-Pfad (`matrix_event_id`). *Stützt sich auf ARC-04/ARC-05 (Migrationen + Transaktionen).*
11. **SEC-07** — Dedup-/Listing-Queries owner-skopieren (`hasEventForThreemaMessage`, `listEvents`).

### Tier 4 — Tooling, Schema & Struktur (mittelfristig)

12. **QUA-01** — ESLint (typed) + Prettier + `lint`-CI-Schritt. *Fängt künftig Klassen wie COR-02/QUA-02 automatisch.*
13. **ARC-04** — Versionierter Migration-Runner (forward-only) auf `SqlExecutor`.
14. **ARC-05** — `pg.Pool` mit Reconnect; optionales `transaction(fn)`.
15. **QUA-05 / ARC-02** — Inline-Runtime-String in eine echte `.ts`-Datei auslagern (Typprüfung/Lint/Test); Vendor-Commit pinnen, Bumps an grünen Inventory-Lauf koppeln.
16. **QUA-02** — Toten Export `toMatrixTextMessageEvent` entfernen oder korrekt verdrahten.
17. **QUA-03 / SEC-05** — Runtime-`console.*`-Logging über Pino-Child leiten (einheitliche Redaction/Levels/JSON).

### Tier 5 — Bekannte Limitierungen / Härtungshinweise (bewusst, nach Bedarf)

18. **ARC-03** — Pro-Owner-Ghost-Namespacing, falls echter Multi-Tenant-Betrieb. *(Known Limitation.)*
19. **ARC-07** — Gruppen-Mitgliedschaft synchronisieren. *(Known Limitation, Roadmap.)*
20. **SEC-04** — Namespace-Regex auf Domain/Ende verankern.
21. **ARC-06 / SEC-09** — TLS-Pins ins Headless-Wiring übernehmen oder Entpinnung dokumentieren.
22. **SEC-06 / QUA-04** — Profilpfad-Containment-Check; strengere tsconfig-Flags.

### Abgleich mit `PROJECTPLAN.md` (Known Issues)

- **`stop()`-No-op / „Duplicate connection"** → erfasst als **COR-01** (+ Designwurzel **ARC-01**), mit voller Wirkkette inkl. **COR-02/COR-07**.
- **Ghost-IDs nicht pro Owner namespaced** → **ARC-03**.
- **Gruppen-Rooms unvollständige Mitgliedschaft** → **ARC-07**.
- Status-/Observability-Lücken sind implizit in **COR-03** (Fehlerbehandlungs-Policy) und den Logging-Findings **SEC-05/QUA-03** adressiert.
