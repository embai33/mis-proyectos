# Mis proyectos

Aplicación web instalable (PWA) de uso personal para el seguimiento de proyectos de cualquier tipo (IA, hospital, docencia, otros).

- **Hoy**: acciones vencidas, para hoy, en foco y de los próximos 7 días.
- **Proyectos**: área, estado (activo, en pausa, cerrado) y una próxima acción obligatoria.
- **Captura rápida**: botón ＋ (o tecla C) para apuntar una idea y clasificarla después desde la bandeja.
- **Revisión semanal** guiada, proyecto a proyecto.
- Enlaces a Google Calendar (crear evento) y a correos de Gmail en cada proyecto.
- Funciona sin conexión y se sincroniza con Supabase al volver la red.

Sin dependencias de compilación: HTML, CSS y JavaScript estáticos. Librerías incluidas en `vendor/` (supabase-js 2.120.1, SheetJS 0.18.5) para no depender de CDN externos.

## Seguridad
- Registro bloqueado en la base de datos para cualquier correo distinto del propietario (tabla `app_owner`).
- Políticas RLS: cada fila solo es accesible para su propietario.
- La clave de `config.js` es la clave publicable de Supabase, pensada para ir en el navegador.
- **No introducir datos de pacientes.**

## Anti-pausa de Supabase
`.github/workflows/keepalive.yml` llama dos veces por semana a la función `ping()`.

Creada por [EMB](https://www.linkedin.com/in/emilio-monte-boquet).
