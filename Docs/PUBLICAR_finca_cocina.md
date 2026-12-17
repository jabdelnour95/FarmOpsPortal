# Publicar Disponibilidad → Cocina → Cosecha

En este orden. Los pasos 1 a 3 conviene hacerlos seguidos: la app publicada no es compatible con el Worker nuevo.

1. **Supabase → SQL Editor:** ejecutar `Docs/finca_cocina.sql` completo.
2. Confirmar que existe el trigger que crea la factura interna al cosechar:

   ```sql
   SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.harvests'::regclass AND NOT tgisinternal;
   ```

   Deben aparecer el trigger de factura (`trg_harvest_invoice`), `trg_harvest_order_status` y `trg_harvest_invoice_update`. Si falta el primero, no publicar: las cosechas quedarían sin valor.
3. **Worker:** `cd worker && wrangler deploy`.
4. **Frontend:** unir la rama `feature/finca-cocina` a `main` y hacer push. GitHub Pages publica solo.
5. **Cuentas de Cocina:** en Supabase → Authentication → Users, crear cada usuario. Después:

   ```sql
   UPDATE public.profiles SET role = 'kitchen', full_name = 'NOMBRE', active = true
    WHERE id = (SELECT id FROM auth.users WHERE email = 'CORREO');
   INSERT INTO public.profile_departments (profile_id, department)
   SELECT id, 'kitchen' FROM auth.users WHERE email = 'CORREO'
   ON CONFLICT DO NOTHING;
   ```

6. Probar con datos reales: una persona de Finca guarda la disponibilidad, Cocina pide, Finca registra la cosecha del pedido y se revisa que el pedido quede «Entregada» o «Entregada parcial».
7. Seguir `Docs/GOOGLE_SHEETS_SYNC.md`.
