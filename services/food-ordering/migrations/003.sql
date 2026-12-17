-- The private service identity on the gateway is food-ordering. As for food-worker
-- in 001, the restrictive outlet, actor, grant and tenant policies always apply.
DO $worker$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['food_outlets','food_menu_items','food_orders','food_pos_submissions']
  LOOP
    EXECUTE format($p$
      CREATE POLICY service_read ON %I FOR SELECT TO rmz_runtime
        USING (current_setting('app.role', true) = 'food-ordering')
    $p$, t);
    EXECUTE format($p$
      CREATE POLICY service_update ON %I FOR UPDATE TO rmz_runtime
        USING (current_setting('app.role', true) = 'food-ordering')
    $p$, t);
    IF t <> 'food_orders' THEN
      EXECUTE format($p$
        CREATE POLICY service_insert ON %I FOR INSERT TO rmz_runtime
          WITH CHECK (current_setting('app.role', true) = 'food-ordering')
      $p$, t);
    END IF;
  END LOOP;
END
$worker$;

CREATE POLICY current_outlet_stock ON food_menu_items FOR SELECT TO rmz_runtime USING (
  current_setting('app.role', true) = 'outlet' AND nullif(current_setting('app.shift_id', true),'') IS NOT NULL
);

GRANT SELECT, INSERT ON food_outlets, food_menu_items, food_carts, food_cart_lines,
  food_orders, food_pos_submissions TO rmz_runtime;
GRANT UPDATE (name,source_revision,is_open,synced_at,version) ON food_outlets TO rmz_runtime;
GRANT UPDATE (name,price_paise,allocated,held,menu_version,version) ON food_menu_items TO rmz_runtime;
GRANT UPDATE (status,obligation_id,review_open,code_key_id,code_expires_at,collection_operation_id,
  delivery_id,completed_at,version) ON food_orders TO rmz_runtime;
GRANT UPDATE (pos_order_id,attempts,lookup_for_attempt,next_check_at,version)
  ON food_pos_submissions TO rmz_runtime;
