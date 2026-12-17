# Datos de la finca en Google Sheets

Supabase es la única fuente de verdad. La hoja es un espejo de solo lectura: lo que se edite en las pestañas `Datos_*` se borra en la siguiente actualización. Las correcciones se hacen en la app y los análisis propios van en otras pestañas.

Costo: ₡0.

## Instalación (una sola vez)

Requisito: haber ejecutado `Docs/finca_cocina.sql` en Supabase.

1. Creá una hoja de cálculo nueva en Google Sheets, con una cuenta de Tierramor.
2. Abrí **Extensiones → Apps Script**.
3. Borrá el contenido, pegá todo `scripts/google-sheets-sync.gs` y guardá.
4. Volvé a la hoja y recargá la página. Aparece el menú **Finca Tierramor**.
5. **Finca Tierramor → Configurar conexión**. Google pide permisos la primera vez; aceptalos y volvé a elegir la opción.
   - URL del proyecto: Supabase → Project Settings → API.
   - Clave **pública** (`anon` o `publishable`). Nunca la `service_role` ni una clave `sb_secret_`.
6. Copiá la línea SQL que aparece, pegala en el **SQL Editor** de Supabase y ejecutala.
7. **Finca Tierramor → Actualizar datos**. Se crean las cuatro pestañas.
8. **Finca Tierramor → Activar actualización diaria (6 a. m.)**.

Antes del reporte del viernes: **Finca Tierramor → Actualizar datos**. La hora de la última actualización queda como nota en la celda A1.

## Pestañas

| Pestaña | Contenido |
|---|---|
| `Datos_Cosechas` | Cosechas con área, cama, precio de referencia, valor (colones) y pedido |
| `Datos_Siembras` | Lotes sembrados con camas y estado |
| `Datos_Biofabrica` | Producciones cerradas y salidas con destino |
| `Datos_Inventarios` | Stock actual de materias primas y producto terminado |

El histórico de AppSheet no está incluido: solo lo registrado en esta app.

## Seguridad

- El script solo puede llamar la función `finca_reporte`, que entrega esos cuatro reportes.
- El token está en las propiedades del script y en Supabase solo se guarda su hash.
- Quien pueda editar el script puede ver el token. Compartí la hoja como **lector** salvo que la persona deba administrar la sincronización.

Para revocar el acceso y generar un token nuevo:

```sql
DELETE FROM public.report_tokens WHERE label = 'google-sheets';
```

Después, en Apps Script → Configuración del proyecto → Propiedades del script, borrá `REPORT_TOKEN` y repetí los pasos 5 y 6.

## Si falla

| Mensaje | Causa probable |
|---|---|
| `Token de reporte inválido` | Falta ejecutar la línea del paso 6 |
| `404` / `PGRST202` | No se ejecutó `Docs/finca_cocina.sql` |
| `401` | La clave pública está mal o fue reemplazada en Supabase |

Los errores de la actualización diaria llegan por correo a quien la activó.
