# Guía de preguntas y manejo de crisis para la demo

Pensada para responder al jurado y resolver fallos en vivo sin improvisar. Todo lo
que aparece aquí se comprobó sobre el sistema real durante los ensayos; lo que **no**
está terminado se dice como tal (sección 5). Regla de oro: ante la duda, **decir lo
que es verdad**. Una limitación reconocida con su motivo suma; una funcionalidad
inventada se cae en la siguiente pregunta.

Datos de la demo: `http://localhost:5173/login` · empresa `demo-barranquilla` ·
`admin@demo-baq.co` (coordinación) · `mensajero.ruta@demo-baq.co` (mensajero) ·
contraseña de todos los usuarios demo: `DemoPassword123!`.

---

## 1. Checklist de 3 minutos antes de empezar

```bash
docker compose ps                                  # postgres, rabbitmq, backend, worker, frontend en Up
docker compose exec backend printenv PACKAGE_GEOCODING_MAPPING_JSON   # debe imprimir el JSON de 08001
docker compose exec postgres psql -U postgres -d sls -c 'SELECT state, count(*) FROM "Package" GROUP BY state;'
```

- Abrir `http://localhost:5173/login` **en una pestaña nueva** y entrar como admin.
- Confirmar que hay guías `CLASSIFIED` y una pareja vehículo–mensajero **libre**
  (Planificación debe mostrar «N aptos» y un vehículo sin ocupar).
- Si ya no quedan guías para planificar: `docker compose exec backend npm run demo:seed:route`.
- Cerrar navegadores y programas pesados: el equipo de ensayo tenía ~7 GB de RAM y
  Docker se volvió inestable con menos de 500 MB libres.

---

## 2. Preguntas del jurado: arquitectura

**¿Por qué un monolito modular y no microservicios?**
El problema no exige escalar módulos de forma independiente y cuatro personas no
pueden operar 12 servicios. Mantenemos una sola base de código y una sola imagen,
con módulos por capacidad de negocio (paquetes, rutas, planificación, entregas…) y
fronteras de Clean Architecture comprobadas con tests. Separamos un proceso
(`worker`) solo donde asíncrono aporta valor: consumir eventos y notificar.

**¿Por qué RabbitMQ y no Kafka?**
Necesitamos trabajos fiables: reintentos con espera, enrutamiento, acuses de recibo
y cola de mensajes muertos (DLQ). No necesitamos retención larga ni reproducción de
un log de eventos, que es el punto fuerte de Kafka. Usar ambos habría sido costo sin
beneficio.

**¿Cómo evitan que un evento se procese dos veces?**
Con el patrón *Idempotent Consumer*. La identidad es `tenantId + eventId +
consumerName`, con restricción única en `ProcessedEvent`. En **una** transacción se
registra el evento y se aplica el efecto; el ACK a RabbitMQ va **después** del
commit. Si llega duplicado, se confirma sin repetir el efecto. No prometemos
*exactly-once*: garantizamos efectos idempotentes.

**¿Y si el servicio cae justo entre guardar y publicar el evento?**
Usamos *Outbox*: el evento se guarda en `OutboxEvent` en la misma transacción que el
cambio de negocio y un publicador lo envía a RabbitMQ con confirmaciones. Si el
broker o el worker están caídos, la API sigue funcionando y los eventos quedan
`PENDING` hasta que se pueda publicar. Se puede ver con la consulta de la guía de
demo (`SELECT "eventType", status, count(*) FROM "OutboxEvent" ...`).

**¿Qué pasa con un mensaje que siempre falla?**
Reintentos acotados con espera creciente (colas `.retry.5s`, `.10s`, `.20s`) y, al
agotarse o ser un contrato inválido, va a la DLQ con evento original, tenant, cola
origen, consumidor, intentos y motivo. No hay bucles infinitos. La reinyección es
deliberada y auditada (`messaging:ops`).

**¿Un paquete sin capacidad o sin vehículo es un error?**
No. Es un **resultado de negocio**: el paquete queda `PENDING_ASSIGNMENT` con su
motivo (`NO_VEHICLE_AVAILABLE`, `NO_CAPACITY`, `NO_COURIER_AVAILABLE`) y se expone
en «Pendientes» para asignación manual. Lo mostramos en vivo con la guía 3. Mandarlo
a la DLQ habría sido tratar una situación normal como una falla técnica.

**¿Qué patrones de diseño implementaron y dónde se ven?**
- *Chain of Responsibility*: validación de asignación (tenant, duplicados, datos,
  coordenadas, zona, vehículo, peso, volumen, mensajero); cada eslabón rechaza con
  un motivo o delega.
- *State*: ciclo de vida del paquete con transiciones válidas/ inválidas
  (`CLASSIFIED → ASSIGNED_TO_ROUTE → READY_FOR_DISPATCH → IN_TRANSIT…`).
- *Iterator*: recorrer paradas ordenadas/pendientes sin exponer la colección.
- *Idempotent Consumer* y *Outbox*, descritos arriba.

**¿Qué se ve en la demo que pruebe esas decisiones?**
Un paquete pasa `REGISTERED → CLASSIFIED → ASSIGNED_TO_ROUTE → READY_FOR_DISPATCH →
IN_TRANSIT` con historial y eventos publicados; replanificar una ruta ya preparada
devuelve **409** `ROUTE_NOT_EDITABLE`; y el worker procesa los eventos sin mensajes
en la DLQ.

---

## 3. Preguntas del jurado: negocio y algoritmos

**¿Cómo calculan las rutas?** En etapas separadas: coordenadas validadas →
distancia de Haversine implementada por el equipo → agrupación por radio (por
defecto 2500 m) → asignación según capacidad de peso y volumen → ordenamiento de
paradas por vecino más cercano (2-opt opcional).

**¿Es la ruta óptima?** No, y lo decimos: son heurísticas razonables y
deterministas, no un óptimo global. Haversine mide distancia geográfica, no tiempo
de viaje por calles.

**¿Por qué el mapa muestra líneas rectas y no sigue las calles?**
Porque la línea une las paradas en el orden calculado; la propia pantalla lo avisa:
no es navegación giro a giro ni GPS. El proyecto ya carga el grafo vial de OSM y
tiene servicios para calcular caminos por calles, pero **aún no están conectados**
a la API ni al mapa. Es trabajo futuro acotado, no una funcionalidad entregada.

**¿Cómo convierten una dirección en coordenadas?** Con un adaptador de geocodificación
sobre un extracto de OpenStreetMap de El Prado–Alto Prado. No construimos un
geocodificador completo: hay formato obligatorio y cobertura acotada (calles ~70–82).

**¿Qué formato de dirección aceptan?**
`CALLE|CL|CARRERA|CRA|KR <número> # <número> - <número>`, por ejemplo
`CALLE 74 # 52-16`. `Cra 51 #98 10` o `Cl 116 #42b'91` se registran, pero quedan
«Formato no soportado» y no entran a rutas automáticas hasta corregirlas.

**¿Qué pasa si un mensajero ya está en una ruta?** Mientras haya una ruta
`IN_PROGRESS`, su vehículo y su mensajero quedan ocupados en cualquier fecha hasta
cerrarla. Por eso, para crear otra ruta hace falta otra pareja libre.

---

## 4. Preguntas del jurado: seguridad, multiempresa y calidad

**¿Cómo se aíslan los datos entre empresas?** Cada empresa es un `Tenant`; todas las
tablas operativas llevan `tenantId`, se deriva de la sesión autenticada (nunca de lo
que envía el front) y PostgreSQL aplica *Row Level Security*. Los identificadores
únicos incluyen el `tenantId`. Un usuario de otra empresa recibe «no encontrado», sin
revelar si el recurso existe.

**¿Cómo protegen la sesión?** Cookie `HttpOnly` y `SameSite=Lax`, verificación de
origen contra CSRF en peticiones que modifican datos, límite de intentos de login
y contraseñas con argon2. Los permisos se validan en el backend, no solo en el front.

**¿Cuántas pruebas hay y qué cubren?** En el último ensayo: **163 suites y 1498
tests** del backend en verde, y **182 tests** del front (2 intermitentes por carga
del equipo, que pasan al repetirlos solos). Son pruebas unitarias con dobles. Las de
integración (`make integration-test TEST=demo-01`, tenant, RabbitMQ…) necesitan una
base desechable y se corren aparte; no las presentes como ejecutadas si no lo hiciste.

**¿Cómo reproducen la demo?** `npm run demo:seed` reinicia solo el tenant demo y
`npm run demo:seed:route` agrega tres guías listas para planificar. Ambos son
idempotentes y pasan por los mismos casos de uso que la interfaz.

---

## 5. Alcance: qué decir con honestidad

| Pregunta | Respuesta verdadera |
| --- | --- |
| ¿Está terminado? | Es un MVP. Registro, clasificación, planificación, pendientes, preparación e inicio de ruta funcionan de punta a punta con eventos y worker. |
| ¿Se pueden registrar entregas, fallos y evidencia? | Existen en el backend (entrega, fallo, reprogramación, devolución, evidencia, incidentes, cierre), con tests. La pantalla de resultado de parada de la UI aún es **simulada**: no la presentes como terminada. |
| ¿Notificaciones por correo y bandeja interna? | La persistencia real de la bandeja está en desarrollo (NOTIF-01) y el correo (NOTIF-02) está pendiente. Un fallo de notificación nunca revertirá una entrega. |
| ¿Rastreo público del paquete? | Pendiente de implementación funcional. |
| ¿GPS en tiempo real, app móvil, optimización global? | Fuera del MVP por decisión de alcance. |

Frase útil: *«Eso está modelado y probado en el backend; la integración en la
interfaz es el siguiente paso, y preferimos decirlo antes que simularlo.»*

---

## 6. Crisis en vivo: síntoma → causa → solución

| Síntoma | Causa probable | Qué hacer |
| --- | --- | --- |
| Login da «Correo, empresa o contraseña incorrectos» | La empresa demo no existe o se reinició y la sesión es antigua | Verifica slug `demo-barranquilla`. Si no hay datos: `docker compose exec backend npm run demo:seed`. Tras un reset, volver a iniciar sesión. |
| Pantalla en blanco o «Cargando…» sin fin | Pool de conexiones del navegador atascado, o Docker sin memoria | Abrir **pestaña nueva**. Si sigue, `docker compose ps` y `docker stats --no-stream`. |
| Docker no responde o los contenedores se quedan en `Created` | Poca RAM (<500 MB libres) | Cerrar programas, reiniciar Docker Desktop. Para la demo se puede **apagar el worker** (`docker compose stop worker`): login, paquetes y rutas siguen funcionando. |
| Backend no compila: `Cannot find module 'amqplib'` | Volumen `node_modules` anterior a una dependencia nueva | `docker compose up -d --force-recreate --renew-anon-volumes backend worker frontend`. No toca `postgres_data`. |
| Las guías salen «Catálogo no listo» (`DATASET_NOT_READY`) y no se pueden seleccionar | Falta `PACKAGE_GEOCODING_MAPPING_JSON` | Configurarla en `backend/.env.docker` y recrear el backend (ver `mvp-demo.md`). |
| Registro dice «Formato no soportado» | Dirección fuera del patrón o del dataset | Usar `Corregir dirección` en el detalle con una dirección del extracto, p. ej. `CALLE 74 # 52-16`. |
| «Ejecución completada sin nuevas rutas» | Pareja vehículo–mensajero ocupada o fecha pasada | Es resultado de negocio (`NO_VEHICLE_AVAILABLE`), no fallo. Registrar otra pareja en Vehículos/Mensajeros, o cerrar la ruta en curso. La fecha por defecto ahora es mañana. |
| No quedan guías para planificar | Ya se consumieron en ensayos | `docker compose exec backend npm run demo:seed:route` (necesita una pareja libre). |
| Planificación abre en otra zona y muestra «0 aptos» | Las guías están en otra zona | Cambiar «Zona operativa» a `NORTH`. |
| `409 ROUTE_NOT_EDITABLE` al replanificar | La ruta ya fue preparada | **Es lo esperado**: el manifiesto está congelado. Mostrarlo como característica. |
| Los eventos no avanzan | Worker o RabbitMQ caídos | `docker compose ps`, `docker compose logs --tail 50 worker`. La API sigue; los eventos quedan en `OutboxEvent` y se publican al volver. Comprobar con `rabbitmqctl list_queues -p sls name consumers messages_ready`. |
| El mapa no muestra fondo | Fallan los tiles externos de OpenStreetMap | Mostrar la lista de paradas: no se ofrece GPS ni navegación. |
| Algo se rompió y no hay tiempo | — | **Plan B** abajo. |

Nunca, en vivo: `demo:reset` (borra datos operativos de **todas** las empresas),
ni tocar la base compartida `sls` con las pruebas de integración.

---

## 7. Plan B

1. **Colección Bruno** `bruno/SLS API/00 Demo MVP`: login, altas, consulta de ruta y
   estado de RabbitMQ, sin depender de la UI.
2. **Prueba integrada** `make integration-test TEST=demo-01`: recorre clasificación →
   planificación → pendiente → recuperación → preparación → rechazo de edición sobre
   una base desechable.
3. Evidencia técnica con las consultas SQL de `mvp-demo.md` (estados de paquetes,
   `OutboxEvent`, `ProcessedEvent`).
4. Capturas o grabación del recorrido completo, tomadas en un ensayo limpio.

---

## 8. Reparto sugerido durante la demo

- **Quien presenta:** conduce el recorrido y no toca la terminal.
- **Quien opera:** tiene la terminal lista con los comandos de la sección 6.
- **Quien responde:** toma las preguntas de las secciones 2–5.
- Si algo falla: decir qué es y qué se hace («el worker se detuvo; los eventos quedan
  guardados en el outbox y se publican al volver»), aplicar la solución sin prisa y
  seguir. Un fallo explicado con claridad demuestra que se entiende el sistema.
