# NFC Tags

*[English](README.md) · Español*

Una app de hábitos para Android en la que registras tocando un sticker NFC, y que solo
te recuerda lo que todavía no has cubierto. Lo interesante es el motor: un paquete puro
de TypeScript que corre en el teléfono, reparte una meta en ventanas de tiempo, decide
qué significa cada toque y planea los recordatorios del día.

![Tres pantallas de la app: Hoy, con la hidratación 500 ml atrasada; el hábito de hidratación con dos registros NFC; y un mes de hábitos en cuadrícula diaria](docs/images/app.png)

*Son las pantallas y el motor reales de la app, renderizados en un navegador con
react-native-web, con los hábitos de [`profiles/example.json`](profiles/example.json) y
un historial inventado. En un teléfono cambian las fuentes y los iconos. La interfaz
está en inglés.*

## Qué hace

- **Tocar para registrar.** Un sticker en la botella registra un vaso de agua. El toque
  lo captura una actividad pequeña en Kotlin, sin pasar por el navegador ni por una
  pantalla de la app.
- **Seis tipos de hábito**: una cantidad diaria, una hora límite, horas fijas, un tope,
  cada N días, y N veces por semana o por mes.
- **Recordatorios solo de lo que falta.** Si te adelantas, los siguientes se cancelan.
  Hay horas de silencio y topes por ventana y por día.
- **Hoy, historial, correcciones y deshacer.** Los días pasados se pueden corregir, y
  cambiar una meta conserva la anterior para los días previos.
- **Escribir y comprobar stickers desde la app.** Un sticker solo guarda un id opaco, así
  que se puede asignar a otro hábito sin reescribir el chip.

## Del toque al recordatorio

```mermaid
flowchart TD
    sticker(["Sticker NFC: un id opaco"]) --> tap["TapActivity (Kotlin)"]
    tap --> feedback["Vibra y muestra una notificación"]
    tap --> spool[/"Spool: un archivo JSON por toque"/]
    spool -->|"al abrir la app, o en segundo plano"| ingest["ingest.ts"]
    ingest --> log[("SQLite en el teléfono: registro de eventos y cola de envío")]
    manual["Registro hecho a mano"] --> log
    log --> core["packages/core: ventanas, progreso, plan de recordatorios"]
    core --> screens["Hoy e Historial"]
    core --> alarms["Alarmas de Android, solo de lo que falta"]
    log <-.->|"perfil en la primera sincronización, luego una copia del registro"| api["apps/api"]
```

## Decisiones de ingeniería

**El núcleo es puro.** [`packages/core`](packages/core/src) no tiene dependencias, no
toca disco ni red y nunca lee el reloj: `now` siempre es un argumento. El mismo
código corre en el teléfono, en el servidor y en los tests, y probar "son las 23:50 de
un domingo" no necesita mocks.

**Las ventanas son el plan, los eventos son el registro.** Una meta se convierte en
ventanas concretas ([`generate.ts`](packages/core/src/windows/generate.ts)) y el atraso
solo cuenta las que ya cerraron ([`progress.ts`](packages/core/src/progress.ts)). Lo que
sobra pasa a las ventanas siguientes
([`applyEvent.ts`](packages/core/src/apply/applyEvent.ts)), así que tomar agua antes de
tiempo nunca se lee como ir atrasado.

**Un toque se puede entregar dos veces y contar una.** Kotlin crea el id del evento en
el momento del toque. La ingesta [primero lo guarda y después borra el
archivo](apps/mobile/src/ingest.ts), así que si la app muere entre los dos pasos el
toque se repite en vez de perderse, y el id repetido se ignora. Leer el mismo sticker
dos veces seguidas es otra regla, basada en el tiempo.

**Los recordatorios son un plan, no una consulta periódica.** Una app no está corriendo
la mayor parte del día, así que [`planReminders`](packages/core/src/schedule.ts) calcula
todas las alarmas de hoy de una vez y [`reconcile`](apps/mobile/src/reminders.ts) cambia
solo las que difieren de las que Android ya tiene. El evaluador anterior, el del
servidor, usa las mismas reglas, y [un
test](packages/core/src/reminders.agreement.test.ts) recorre un día minuto a minuto para
comprobar que coinciden.

**Un motor, no dos.** Antes el estado era del servidor. Pasó al teléfono después de que
un portátil dormido dejara la app mostrando los números del día anterior
([la decisión](docs/where-the-engine-runs.md)). La API se está retirando, y [una
comprobación en CI](scripts/check-boundaries.mjs) impide que sume nuevos imports del
núcleo.

## Prueba el motor

No hace falta un teléfono. Después de `pnpm install && pnpm build`, guarda esto como
`demo.mjs` en la raíz del repositorio y ejecuta `node demo.mjs`:

```js
import { readFileSync } from 'node:fs';
import { applyEvent, generateWindows, planReminders, toInstant } from './packages/core/dist/index.js';

const { timezone, habits } = JSON.parse(readFileSync('profiles/example.json', 'utf8'));
const habit = { ...habits[0], id: 'hydration' }; // 2.5 L a day, in steps of 500 ml
const day = '2026-08-20';
const now = toInstant(day, '07:25', timezone);
const event = { client_event_id: 'tap-1', source: 'nfc', occurred_at: now, value: 1000 };

const windows = generateWindows({ habit, localDate: day, timezone }).map((window) => ({
  ...window, id: `w${window.index}`, habit_id: habit.id, filled_value: 0, status: 'pending',
}));
const reminders = (windows) =>
  planReminders({ habit, windows, now, timezone, localDate: day, today: day })
    .map(({ at }) => new Date(at).toLocaleTimeString('en-GB', { timeZone: timezone, timeStyle: 'short' }))
    .join(' ');

console.log('nothing logged ', reminders(windows));
console.log('1 L at 07:25   ', reminders(applyEvent({ habit, windows, event, now }).windows));
console.log('same tap again ', applyEvent({ habit, windows, event, now, recentEvents: [event] }).reason);
```

```
nothing logged  09:51 12:27 15:03 17:39
1 L at 07:25    15:03 17:39 20:15
same tap again  idempotent
```

Un litro cubre las dos primeras ventanas, así que sus recordatorios desaparecen. El
hábito permite cuatro recordatorios al día, y por eso ahora cabe el de las 20:15.

## Cómo ejecutarlo

Requiere Node 20+ y pnpm.

```bash
pnpm install
pnpm verify    # build, tipos, tests, lint y la comprobación de límites
```

`pnpm verify` pasa con **973 tests**: 235 en core, 47 en schemas, 61 en client, 225 en la
API y 405 en la app. El SQL de la app se prueba contra un SQLite real.

**La app de Android** necesita Java 17, el SDK de Android y un teléfono con NFC. No hay un
APK publicado. En [`apps/mobile/README.md`](apps/mobile/README.md) están los pasos y la
configuración que decide a qué stickers responde la app.

**La API** corre en local sobre SQLite. Un teléfono nuevo la necesita una vez, para
recibir sus hábitos, zona horaria y horas de silencio; después de esa sincronización la
app funciona sin ella.

```bash
cp profiles/example.json profiles/mine.json    # ignorado por git; edítalo a tu gusto
cd apps/api
cp .env.example .env
pnpm seed ../../profiles/mine.json "My phone"  # imprime un token y los ids de los stickers
pnpm dev
```

Un toque es entonces una petición:

```bash
curl -X POST http://localhost:8787/v1/events \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"client_event_id":"'"$(node -p 'crypto.randomUUID()')"'","tag_id":"<id del sticker>","source":"nfc"}'
```

## Estado y limitaciones

Un proyecto personal, hecho para una sola persona, que todavía cambia.

- **Solo Android.** iOS está diseñado pero no construido.
- **Una instalación nueva necesita la API una vez.** Hasta esa primera sincronización el
  teléfono no tiene zona horaria ni límite del día, así que los hábitos creados en él no
  aparecen en Hoy.
- **Un toque cuenta cuando la app vuelve a correr**: al abrirla, o en una tarea en segundo
  plano que Android ejecuta, como mucho, cada 15 minutos. Hasta entonces puede sonar un
  recordatorio de algo que acabas de registrar.
- **Todavía no hay copia de seguridad fuera del teléfono.** El código para crearla y
  restaurarla está escrito y probado, pero nada la sube, así que el teléfono puede tener
  la única copia.
- **Errores conocidos del motor**: las horas que caen dentro de un cambio de horario se
  resuelven mal, y un hábito de tipo "tope" muestra lo que no usaste como si fuera un
  atraso. Estos y otros están en
  [what-the-engine-gets-wrong.md](docs/what-the-engine-gets-wrong.md).
- **El tope diario de recordatorios se reinicia** cada vez que se replanea el día, así que
  se puede superar.

En un Pixel 9a, el último arranque en frío registrado tardó 91 ms desde el inicio del
proceso hasta la confirmación, con un presupuesto de 300 ms. Es un solo teléfono, medido
el 23 de agosto de 2026 ([protocolo](apps/mobile/README.md)).

## Estructura

```
packages/core      el motor: ventanas, toques, progreso, recordatorios
packages/schemas   contratos zod que comparten la app y la API, más un JSON Schema
packages/client    cliente de la API y cola de envío sin conexión
apps/mobile        app Expo; la captura del toque en Kotlin está en android-src/
apps/api           API con Hono y SQLite, en proceso de retiro
profiles/          configuración de hábitos de ejemplo
docs/              notas de diseño y decisiones (en inglés)
```

[docs/README.md](docs/README.md) indica qué notas de diseño vale la pena leer primero.

## Licencia

[MIT](LICENSE)
