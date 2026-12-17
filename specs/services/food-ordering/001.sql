-- PostgreSQL 16, Food's private database. Apply atomically alongside the common tables.
CREATE TABLE food_outlets (
  tenant_id text NOT NULL, campus_id text NOT NULL, outlet_id text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  connector_id text NOT NULL, source_revision bigint NOT NULL CHECK (source_revision >= 0),
  is_open boolean NOT NULL DEFAULT false, synced_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, outlet_id)
);

-- A source snapshot can replace the allocation only after reconciling outstanding holds.
CREATE TABLE food_menu_items (
  tenant_id text NOT NULL, campus_id text NOT NULL, outlet_id text NOT NULL, sku text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  price_paise bigint NOT NULL CHECK (price_paise BETWEEN 0 AND 9007199254740991),
  allocated integer NOT NULL CHECK (allocated >= 0),
  held integer NOT NULL DEFAULT 0 CHECK (held BETWEEN 0 AND allocated),
  menu_version bigint NOT NULL CHECK (menu_version > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campus_id, outlet_id, sku),
  FOREIGN KEY (tenant_id, campus_id, outlet_id) REFERENCES food_outlets
);

-- Quotes and their lines are append-only. A new quote requires a new cart.
CREATE TABLE food_carts (
  tenant_id text NOT NULL, campus_id text NOT NULL, outlet_id text NOT NULL, cart_id text NOT NULL,
  customer_id text NOT NULL, grant_id text NOT NULL, grant_version bigint NOT NULL CHECK (grant_version >= 0),
  channel text NOT NULL CHECK (channel IN ('EMPLOYEE', 'VISITOR_WEB')),
  visit_id text, member_id text, menu_version bigint NOT NULL CHECK (menu_version > 0),
  gross_paise bigint NOT NULL CHECK (gross_paise BETWEEN 0 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, outlet_id, cart_id),
  UNIQUE (tenant_id, campus_id, outlet_id, cart_id, customer_id, channel),
  FOREIGN KEY (tenant_id, campus_id, outlet_id) REFERENCES food_outlets,
  CHECK (expires_at > created_at),
  CHECK ((channel = 'VISITOR_WEB' AND visit_id IS NOT NULL AND member_id IS NOT NULL)
      OR (channel = 'EMPLOYEE' AND visit_id IS NULL AND member_id IS NULL))
);

CREATE TABLE food_cart_lines (
  tenant_id text NOT NULL, campus_id text NOT NULL, outlet_id text NOT NULL, cart_id text NOT NULL,
  sku text NOT NULL, quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  price_paise bigint NOT NULL CHECK (price_paise BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (tenant_id, campus_id, outlet_id, cart_id, sku),
  FOREIGN KEY (tenant_id, campus_id, outlet_id, cart_id) REFERENCES food_carts,
  FOREIGN KEY (tenant_id, campus_id, outlet_id, sku) REFERENCES food_menu_items
);

CREATE TABLE food_orders (
  tenant_id text NOT NULL, campus_id text NOT NULL, outlet_id text NOT NULL, order_id text NOT NULL,
  cart_id text NOT NULL, customer_id text NOT NULL, channel text NOT NULL,
  fulfilment text NOT NULL CHECK (fulfilment IN ('PICKUP', 'DESK')), destination_id text,
  status text NOT NULL DEFAULT 'AWAITING_FUNDING' CHECK (status IN (
    'AWAITING_FUNDING','POS_PENDING','ACCEPTED','PREPARING','READY',
    'COLLECTED','DELIVERED','REJECTED','EXPIRED','CANCELLED'
  )),
  obligation_id text, hold_expires_at timestamptz NOT NULL, review_open boolean NOT NULL DEFAULT false,
  code_key_id text, code_expires_at timestamptz, collection_operation_id text,
  delivery_id text, completed_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campus_id, outlet_id, order_id),
  UNIQUE (tenant_id, campus_id, outlet_id, cart_id),
  UNIQUE (tenant_id, campus_id, order_id),
  UNIQUE (tenant_id, campus_id, outlet_id, collection_operation_id),
  UNIQUE (tenant_id, campus_id, obligation_id),
  UNIQUE (tenant_id, campus_id, delivery_id),
  FOREIGN KEY (tenant_id, campus_id, outlet_id, cart_id, customer_id, channel)
    REFERENCES food_carts (tenant_id, campus_id, outlet_id, cart_id, customer_id, channel),
  CHECK (hold_expires_at > created_at),
  CHECK ((fulfilment = 'DESK') = (destination_id IS NOT NULL)),
  CHECK (channel = 'EMPLOYEE' OR fulfilment = 'PICKUP'),
  CHECK ((status IN ('AWAITING_FUNDING','EXPIRED','CANCELLED')) = (obligation_id IS NULL)),
  CHECK ((status = 'READY' AND fulfilment = 'PICKUP') = (code_key_id IS NOT NULL)),
  CHECK ((code_key_id IS NULL) = (code_expires_at IS NULL)),
  CHECK (status <> 'COLLECTED' OR fulfilment = 'PICKUP'),
  CHECK ((status = 'COLLECTED') = (collection_operation_id IS NOT NULL)),
  CHECK (status <> 'DELIVERED' OR fulfilment = 'DESK'),
  CHECK ((status = 'DELIVERED') = (delivery_id IS NOT NULL)),
  CHECK ((status IN ('COLLECTED','DELIVERED')) = (completed_at IS NOT NULL))
);
CREATE INDEX food_customer_orders ON food_orders (tenant_id, campus_id, customer_id, created_at DESC, order_id);
CREATE INDEX food_outlet_orders ON food_orders (tenant_id, campus_id, outlet_id, created_at DESC, order_id);
CREATE INDEX food_expiry ON food_orders (tenant_id, campus_id, outlet_id, hold_expires_at)
  WHERE status = 'AWAITING_FUNDING';

-- The external reference is the original order ID. Persist the connector and policy at dispatch.
CREATE TABLE food_pos_submissions (
  tenant_id text NOT NULL, campus_id text NOT NULL, outlet_id text NOT NULL, order_id text NOT NULL,
  connector_id text NOT NULL, pos_order_id text,
  supports_lookup boolean NOT NULL DEFAULT false, deduplicates boolean NOT NULL DEFAULT false,
  retry_limit integer NOT NULL DEFAULT 0 CHECK (retry_limit >= 0),
  attempts integer NOT NULL DEFAULT 1, lookup_for_attempt integer NOT NULL DEFAULT 0,
  review_at timestamptz NOT NULL, next_check_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campus_id, outlet_id, order_id),
  FOREIGN KEY (tenant_id, campus_id, outlet_id, order_id) REFERENCES food_orders,
  UNIQUE (tenant_id, campus_id, outlet_id, connector_id, pos_order_id),
  CHECK (attempts BETWEEN 1 AND 1::bigint + retry_limit),
  CHECK (retry_limit = 0 OR (supports_lookup AND deduplicates)),
  CHECK (lookup_for_attempt BETWEEN attempts - 1 AND attempts),
  CHECK (attempts = 1 OR (supports_lookup AND deduplicates))
);
CREATE INDEX food_pos_due ON food_pos_submissions (tenant_id, campus_id, outlet_id, next_check_at)
  WHERE next_check_at IS NOT NULL;

-- A retry consumes proof of a *previously recorded* lookup of the last attempt.
CREATE FUNCTION food_dispatch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.attempts <> 1 OR NEW.lookup_for_attempt <> 0 THEN
      RAISE EXCEPTION 'invalid dispatch' USING ERRCODE = '23514';
    END IF;
  ELSIF (NEW.tenant_id, NEW.campus_id, NEW.outlet_id, NEW.order_id, NEW.connector_id,
         NEW.supports_lookup, NEW.deduplicates, NEW.retry_limit, NEW.review_at)
    IS DISTINCT FROM
        (OLD.tenant_id, OLD.campus_id, OLD.outlet_id, OLD.order_id, OLD.connector_id,
         OLD.supports_lookup, OLD.deduplicates, OLD.retry_limit, OLD.review_at)
    OR (OLD.pos_order_id IS NOT NULL AND NEW.pos_order_id IS DISTINCT FROM OLD.pos_order_id)
    OR NEW.version <> OLD.version + 1 OR NEW.lookup_for_attempt < OLD.lookup_for_attempt
    OR (NEW.attempts <> OLD.attempts AND (
      NEW.attempts <> OLD.attempts + 1 OR OLD.lookup_for_attempt <> OLD.attempts
      OR NEW.lookup_for_attempt <> OLD.lookup_for_attempt OR NEW.pos_order_id IS NOT NULL
      OR clock_timestamp() >= OLD.review_at
    )) THEN
    RAISE EXCEPTION 'unsafe dispatch or changed POS binding' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.attempts <> OLD.attempts THEN
    PERFORM FROM food_orders WHERE (tenant_id, campus_id, outlet_id, order_id)
       = (NEW.tenant_id, NEW.campus_id, NEW.outlet_id, NEW.order_id)
       AND status = 'POS_PENDING' AND NOT review_open FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'dispatch requires pending funded order' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION food_dispatch_guard() FROM PUBLIC;
CREATE TRIGGER food_dispatch BEFORE INSERT OR UPDATE ON food_pos_submissions
  FOR EACH ROW EXECUTE FUNCTION food_dispatch_guard();

-- A locked row has one path to readiness. Repeated updates cannot reissue or extend a code.
CREATE FUNCTION food_order_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'AWAITING_FUNDING' OR NEW.hold_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'invalid initial order state' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'AWAITING_FUNDING' AND NEW.status = 'EXPIRED' AND OLD.hold_expires_at > clock_timestamp() THEN
    RAISE EXCEPTION 'hold still active' USING ERRCODE = '23514';
  END IF;
  IF (NEW.tenant_id, NEW.campus_id, NEW.outlet_id, NEW.order_id, NEW.cart_id, NEW.customer_id,
      NEW.channel, NEW.fulfilment, NEW.destination_id, NEW.hold_expires_at, NEW.created_at)
    IS DISTINCT FROM
     (OLD.tenant_id, OLD.campus_id, OLD.outlet_id, OLD.order_id, OLD.cart_id, OLD.customer_id,
      OLD.channel, OLD.fulfilment, OLD.destination_id, OLD.hold_expires_at, OLD.created_at)
    OR NEW.version <> OLD.version + 1
    OR (OLD.obligation_id IS NOT NULL AND OLD.obligation_id IS DISTINCT FROM NEW.obligation_id)
    OR OLD.status IN ('REJECTED','EXPIRED','CANCELLED','COLLECTED','DELIVERED') THEN
    RAISE EXCEPTION 'immutable order or stale version' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = OLD.status THEN
    IF (NEW.code_key_id, NEW.code_expires_at) IS DISTINCT FROM (OLD.code_key_id, OLD.code_expires_at) THEN
      RAISE EXCEPTION 'immutable collection window' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.review_open OR OLD.review_open OR NOT (
    (OLD.status = 'AWAITING_FUNDING' AND NEW.status IN ('EXPIRED','CANCELLED'))
    OR (OLD.status = 'AWAITING_FUNDING' AND NEW.status = 'POS_PENDING' AND OLD.hold_expires_at > clock_timestamp())
    OR (OLD.status = 'POS_PENDING' AND NEW.status IN ('ACCEPTED','REJECTED'))
    OR (OLD.status = 'ACCEPTED' AND NEW.status IN ('PREPARING','READY'))
    OR (OLD.status = 'PREPARING' AND NEW.status = 'READY')
    OR (OLD.status = 'READY' AND NEW.status = 'COLLECTED' AND OLD.code_expires_at > clock_timestamp())
    OR (OLD.status = 'READY' AND NEW.status = 'DELIVERED')
  ) THEN
    RAISE EXCEPTION 'invalid order transition' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION food_order_transition() FROM PUBLIC;
CREATE TRIGGER food_order_guard BEFORE INSERT OR UPDATE ON food_orders
  FOR EACH ROW EXECUTE FUNCTION food_order_transition();

-- Scope is mandatory for every policy, even on service jobs. No DELETE or quote updates.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['food_outlets','food_menu_items','food_carts','food_cart_lines','food_orders','food_pos_submissions']
  LOOP
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($policy$
      CREATE POLICY outlet_boundary ON %I AS RESTRICTIVE USING (
        tenant_id = nullif(current_setting('app.tenant_id', true),'')
        AND campus_id = nullif(current_setting('app.campus_id', true),'')
        AND outlet_id = nullif(current_setting('app.resource_id', true),'')
        AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
        AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
        AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
      )$policy$, t);
    EXECUTE format($policy$
      CREATE POLICY worker_read ON %I FOR SELECT USING (current_setting('app.role', true) = 'food-worker')
      $policy$, t);
    EXECUTE format($policy$
      CREATE POLICY worker_insert ON %I FOR INSERT WITH CHECK (current_setting('app.role', true) = 'food-worker')
      $policy$, t);
    IF t NOT IN ('food_carts','food_cart_lines') THEN
      EXECUTE format($policy$
        CREATE POLICY worker_update ON %I FOR UPDATE USING (current_setting('app.role', true) = 'food-worker')
        $policy$, t);
    END IF;
  END LOOP;
END $$;

CREATE POLICY browse ON food_outlets FOR SELECT USING (current_setting('app.role', true) IN ('employee','visitor','site-admin'));
CREATE POLICY browse ON food_menu_items FOR SELECT USING (current_setting('app.role', true) IN ('employee','visitor'));
CREATE POLICY own_cart ON food_carts FOR SELECT USING (
  customer_id = nullif(current_setting('app.actor_id', true),'')
  AND ((current_setting('app.role', true) = 'employee' AND channel = 'EMPLOYEE')
    OR (current_setting('app.role', true) = 'visitor' AND channel = 'VISITOR_WEB'))
);
CREATE POLICY quote ON food_carts FOR INSERT WITH CHECK (
  customer_id = nullif(current_setting('app.actor_id', true),'')
  AND grant_id = nullif(current_setting('app.grant_id', true),'')
  AND grant_version::text = nullif(current_setting('app.grant_version', true),'')
  AND ((current_setting('app.role', true) = 'employee' AND channel = 'EMPLOYEE')
    OR (current_setting('app.role', true) = 'visitor' AND channel = 'VISITOR_WEB'))
);
CREATE POLICY own_lines ON food_cart_lines FOR SELECT USING (
  EXISTS (SELECT FROM food_carts c WHERE c.cart_id = food_cart_lines.cart_id)
);
CREATE POLICY quote_lines ON food_cart_lines FOR INSERT WITH CHECK (
  EXISTS (SELECT FROM food_carts c WHERE c.cart_id = food_cart_lines.cart_id
    AND c.grant_id = current_setting('app.grant_id', true) AND c.expires_at > clock_timestamp())
  AND NOT EXISTS (SELECT FROM food_orders o WHERE o.cart_id = food_cart_lines.cart_id)
);
CREATE POLICY own_order ON food_orders FOR SELECT USING (
  customer_id = nullif(current_setting('app.actor_id', true),'')
  AND ((current_setting('app.role', true) = 'employee' AND channel = 'EMPLOYEE')
    OR (current_setting('app.role', true) = 'visitor' AND channel = 'VISITOR_WEB'))
);
CREATE POLICY place_order ON food_orders FOR INSERT WITH CHECK (
  customer_id = nullif(current_setting('app.actor_id', true),'')
  AND EXISTS (SELECT FROM food_carts c WHERE c.cart_id = food_orders.cart_id
    AND c.grant_id = current_setting('app.grant_id', true) AND c.expires_at > clock_timestamp())
);
CREATE POLICY outlet_orders ON food_orders FOR SELECT USING (
  current_setting('app.role', true) = 'outlet' AND nullif(current_setting('app.shift_id', true),'') IS NOT NULL
);
CREATE POLICY collect ON food_orders FOR UPDATE USING (
  current_setting('app.role', true) = 'outlet' AND nullif(current_setting('app.shift_id', true),'') IS NOT NULL
  AND status = 'READY' AND fulfilment = 'PICKUP' AND NOT review_open
) WITH CHECK (current_setting('app.role', true) = 'outlet' AND status = 'COLLECTED');

CREATE POLICY reserve_stock ON food_menu_items FOR UPDATE USING (current_setting('app.role', true) IN ('employee','visitor'));
CREATE FUNCTION food_hold_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.role', true) IN ('employee','visitor') AND (
    (NEW.tenant_id, NEW.campus_id, NEW.outlet_id, NEW.sku, NEW.name, NEW.price_paise, NEW.allocated, NEW.menu_version)
      IS DISTINCT FROM
    (OLD.tenant_id, OLD.campus_id, OLD.outlet_id, OLD.sku, OLD.name, OLD.price_paise, OLD.allocated, OLD.menu_version)
    OR NEW.held <= OLD.held OR NEW.version <> OLD.version + 1
  ) THEN
    RAISE EXCEPTION 'only a reservation may change stock' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION food_hold_guard() FROM PUBLIC;
CREATE TRIGGER food_hold BEFORE UPDATE ON food_menu_items FOR EACH ROW EXECUTE FUNCTION food_hold_guard();
