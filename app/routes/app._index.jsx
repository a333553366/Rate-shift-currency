import { useState, useEffect, useMemo } from "react";
import {
  useLoaderData,
  useActionData,
  useSubmit,
  useNavigation,
} from "react-router";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  InlineStack,
  Text,
  TextField,
  Select,
  Checkbox,
  RangeSlider,
  ChoiceList,
  Banner,
  Divider,
  Box,
  Badge,
  DataTable,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";

const CURRENCY_CATALOG = [
  { code: "USD", name: "US Dollar", symbol: "$", decimals: 2 },
  { code: "EUR", name: "Euro", symbol: "€", decimals: 2 },
  { code: "GBP", name: "British Pound", symbol: "£", decimals: 2 },
  { code: "CAD", name: "Canadian Dollar", symbol: "CA$", decimals: 2 },
  { code: "AUD", name: "Australian Dollar", symbol: "A$", decimals: 2 },
  { code: "JPY", name: "Japanese Yen", symbol: "¥", decimals: 0 },
  { code: "CHF", name: "Swiss Franc", symbol: "CHF ", decimals: 2 },
  { code: "SEK", name: "Swedish Krona", symbol: "kr ", decimals: 2 },
  { code: "SGD", name: "Singapore Dollar", symbol: "S$", decimals: 2 },
  { code: "HKD", name: "Hong Kong Dollar", symbol: "HK$", decimals: 2 },
  { code: "NZD", name: "New Zealand Dollar", symbol: "NZ$", decimals: 2 },
  { code: "MXN", name: "Mexican Peso", symbol: "MX$", decimals: 2 },
];

const INITIAL_CONFIG = {
  active: true,
  allowedList: ["USD", "EUR", "GBP", "CAD", "AUD", "JPY"],
  localeAutoMatch: true,
  markupPercent: 0,
  priceStrategy: "exact", // exact | dot99 | dot90 | nearest_int
  dockSide: "right", // right | left
  dockOffsetTop: 55,
  accentColor: "#0f172a",
  labelColor: "#f8fafc",
  hoverOrigTooltip: true,
  checkoutBannerEnabled: true,
  checkoutBannerCopy: "Orders are billed in {base} at checkout.",
};

// ================= 后端 Loader =================
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const response = await admin.graphql(`#graphql
    query LoadFxDockData {
      shop {
        id
        currencyCode
        metafield(namespace: "fx_localizer", key: "config_v2") {
          value
        }
      }
      products(first: 6, sortKey: UPDATED_AT, reverse: true) {
        nodes {
          id
          title
          priceRangeV2 {
            minVariantPrice {
              amount
              currencyCode
            }
          }
        }
      }
    }
  `);

  const payload = await response.json();
  const shopNode = payload?.data?.shop;
  const storeCurrency = shopNode?.currencyCode || "USD";

  let stored = {};
  if (shopNode?.metafield?.value) {
    try {
      stored = JSON.parse(shopNode.metafield.value);
    } catch {
      stored = {};
    }
  }

  const catalogSample = (payload?.data?.products?.nodes || []).map((item) => ({
    id: item.id,
    title: item.title,
    amount: parseFloat(item.priceRangeV2?.minVariantPrice?.amount || "0"),
    currency: item.priceRangeV2?.minVariantPrice?.currencyCode || storeCurrency,
  }));

  // 欧洲央行数据源（Frankfurter v1）
  let fxRates = { [storeCurrency]: 1 };
  try {
    const fxRes = await fetch(
      `https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(storeCurrency)}`
    );
    if (fxRes.ok) {
      const fxData = await fxRes.json();
      if (fxData?.rates) {
        fxRates = { ...fxData.rates, [storeCurrency]: 1 };
      }
    }
  } catch (err) {
    console.warn("FX rate fetch skipped:", err);
  }

  return {
    ownerId: shopNode?.id || "",
    storeCurrency,
    config: { ...INITIAL_CONFIG, ...stored },
    catalogSample,
    fxRates,
  };
};

// ================= 后端 Action =================
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const body = await request.formData();
  const ownerId = body.get("ownerId");
  const serialized = body.get("config");

  try {
    const res = await admin.graphql(
      `#graphql
      mutation PersistFxConfig($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields {
            id
          }
          userErrors {
            message
          }
        }
      }`,
      {
        variables: {
          metafields: [
            {
              ownerId,
              namespace: "fx_localizer",
              key: "config_v2",
              type: "json",
              value: serialized,
            },
          ],
        },
      }
    );

    const out = await res.json();
    const errs = out?.data?.metafieldsSet?.userErrors || [];
    if (errs.length > 0) {
      return { saved: false, message: errs[0].message };
    }
    return { saved: true, message: "Configuration published to your storefront." };
  } catch (e) {
    console.error(e);
    return { saved: false, message: "Unable to save settings right now." };
  }
};

// ================= 辅助换算函数 =================
function computeConvertedPrice(baseAmount, baseCode, targetCode, rates, cfg) {
  const info = CURRENCY_CATALOG.find((c) => c.code === targetCode) || {
    symbol: `${targetCode} `,
    decimals: 2,
  };
  if (targetCode === baseCode) {
    return `${info.symbol}${baseAmount.toFixed(info.decimals)}`;
  }

  const rawRate = rates[targetCode] || 1;
  const multiplier = 1 + (Number(cfg.markupPercent) || 0) / 100;
  let value = baseAmount * rawRate * multiplier;

  if (info.decimals === 0) {
    value = Math.round(value);
  } else if (value > 0) {
    if (cfg.priceStrategy === "dot99") {
      value = Math.floor(value) + 0.99;
    } else if (cfg.priceStrategy === "dot90") {
      value = Math.floor(value) + 0.9;
    } else if (cfg.priceStrategy === "nearest_int") {
      value = Math.round(value);
    }
  }

  return `${info.symbol}${value.toFixed(info.decimals)}`;
}

// ================= 前端双栏控制台 =================
export default function FxLocalizerDashboard() {
  const { ownerId, storeCurrency, config: initCfg, catalogSample, fxRates } =
    useLoaderData();
  const actionResult = useActionData();
  const submit = useSubmit();
  const nav = useNavigation();

  const saving = nav.state === "submitting";
  const [cfg, setCfg] = useState(initCfg);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [simTarget, setSimTarget] = useState(
    initCfg.allowedList.find((c) => c !== storeCurrency) || storeCurrency
  );
  const [simInputPrice, setSimInputPrice] = useState("49.50");

  useEffect(() => {
    if (actionResult) setNoticeOpen(true);
  }, [actionResult]);

  const updateField = (key, val) => setCfg((prev) => ({ ...prev, [key]: val }));

  const handleCurrencyChange = (selected) => {
    const safeList = selected.length > 0 ? selected : [storeCurrency];
    updateField("allowedList", safeList);
    if (!safeList.includes(simTarget)) {
      setSimTarget(safeList[0]);
    }
  };

  const handlePersist = () => {
    setNoticeOpen(false);
    submit(
      { ownerId, config: JSON.stringify(cfg) },
      { method: "post" }
    );
  };

  const tableRows = useMemo(() => {
    return catalogSample.map((prod) => [
      prod.title,
      `${prod.currency} ${prod.amount.toFixed(2)}`,
      computeConvertedPrice(prod.amount, storeCurrency, simTarget, fxRates, cfg),
    ]);
  }, [catalogSample, storeCurrency, simTarget, fxRates, cfg]);

  const simulatedOutput = computeConvertedPrice(
    parseFloat(simInputPrice) || 0,
    storeCurrency,
    simTarget,
    fxRates,
    cfg
  );

  return (
    <Page
      title="LocalPrice FX Dock"
      subtitle={`Base store currency: ${storeCurrency} · ECB live exchange rates`}
      primaryAction={{
        content: saving ? "Publishing..." : "Publish Changes",
        onAction: handlePersist,
        loading: saving,
      }}
    >
      <BlockStack gap="500">
        {noticeOpen && actionResult && (
          <Banner
            tone={actionResult.saved ? "success" : "critical"}
            title={actionResult.message}
            onDismiss={() => setNoticeOpen(false)}
          />
        )}

        <Layout>
          {/* 左侧主配置栏 */}
          <Layout.Section>
            <BlockStack gap="400">
              <Card>
                <BlockStack gap="400">
                  <InlineStack align="space-between" blockAlign="center">
                    <Text as="h2" variant="headingMd">
                      Pricing &amp; Detection Engine
                    </Text>
                    <Badge tone={cfg.active ? "success" : undefined}>
                      {cfg.active ? "Live" : "Disabled"}
                    </Badge>
                  </InlineStack>

                  <Checkbox
                    label="Enable side-dock currency switcher on storefront"
                    checked={cfg.active}
                    onChange={(v) => updateField("active", v)}
                  />

                  <Checkbox
                    label="Smart locale detection (uses visitor timezone & browser language, zero external IP tracking)"
                    checked={cfg.localeAutoMatch}
                    onChange={(v) => updateField("localeAutoMatch", v)}
                  />

                  <Checkbox
                    label="Show original store price tooltip when hovering over converted prices"
                    checked={cfg.hoverOrigTooltip}
                    onChange={(v) => updateField("hoverOrigTooltip", v)}
                  />

                  <Divider />

                  <RangeSlider
                    label={`Exchange rate margin buffer: +${cfg.markupPercent}%`}
                    helpText="Optional cushion to offset payment processor currency conversion fees."
                    value={cfg.markupPercent}
                    min={0}
                    max={5}
                    step={0.5}
                    output
                    onChange={(v) => updateField("markupPercent", v)}
                  />

                  <Select
                    label="Price formatting strategy"
                    options={[
                      { label: "Exact converted rate", value: "exact" },
                      { label: "Psychological .99 ending (e.g. €24.99)", value: "dot99" },
                      { label: "Clean .90 ending (e.g. €24.90)", value: "dot90" },
                      { label: "Nearest whole number (e.g. €25.00)", value: "nearest_int" },
                    ]}
                    value={cfg.priceStrategy}
                    onChange={(v) => updateField("priceStrategy", v)}
                  />
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="400">
                  <Text as="h2" variant="headingMd">
                    Active Currencies ({cfg.allowedList.length})
                  </Text>
                  <ChoiceList
                    title="Select currencies available in the storefront drawer"
                    titleHidden
                    allowMultiple
                    choices={CURRENCY_CATALOG.map((c) => ({
                      label: `${c.code} (${c.symbol.trim()}) — ${c.name}`,
                      value: c.code,
                    }))}
                    selected={cfg.allowedList}
                    onChange={handleCurrencyChange}
                  />
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="400">
                  <Text as="h2" variant="headingMd">
                    Side Dock Style &amp; Checkout Note
                  </Text>

                  <InlineStack gap="400" wrap>
                    <Box minWidth="180px">
                      <Select
                        label="Dock edge"
                        options={[
                          { label: "Right Edge", value: "right" },
                          { label: "Left Edge", value: "left" },
                        ]}
                        value={cfg.dockSide}
                        onChange={(v) => updateField("dockSide", v)}
                      />
                    </Box>
                    <Box minWidth="150px">
                      <TextField
                        label="Dock background"
                        value={cfg.accentColor}
                        onChange={(v) => updateField("accentColor", v)}
                        autoComplete="off"
                      />
                    </Box>
                    <Box minWidth="150px">
                      <TextField
                        label="Dock text color"
                        value={cfg.labelColor}
                        onChange={(v) => updateField("labelColor", v)}
                        autoComplete="off"
                      />
                    </Box>
                  </InlineStack>

                  <RangeSlider
                    label={`Vertical dock position: ${cfg.dockOffsetTop}% from top`}
                    value={cfg.dockOffsetTop}
                    min={20}
                    max={80}
                    step={5}
                    output
                    onChange={(v) => updateField("dockOffsetTop", v)}
                  />

                  <Divider />

                  <Checkbox
                    label="Display checkout currency note inside cart"
                    checked={cfg.checkoutBannerEnabled}
                    onChange={(v) => updateField("checkoutBannerEnabled", v)}
                  />

                  {cfg.checkoutBannerEnabled && (
                    <TextField
                      label="Cart notice wording (use {base} for store currency)"
                      value={cfg.checkoutBannerCopy}
                      onChange={(v) => updateField("checkoutBannerCopy", v)}
                      autoComplete="off"
                    />
                  )}
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>

          {/* 右侧实时预览与模拟器 */}
          <Layout.Section variant="oneThird">
            <BlockStack gap="400">
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    Dock Appearance Preview
                  </Text>
                  <Box
                    padding="600"
                    background="bg-surface-secondary"
                    borderRadius="200"
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent:
                          cfg.dockSide === "left" ? "flex-start" : "flex-end",
                      }}
                    >
                      <div
                        style={{
                          background: cfg.accentColor,
                          color: cfg.labelColor,
                          padding: "10px 14px",
                          borderRadius:
                            cfg.dockSide === "left"
                              ? "0 8px 8px 0"
                              : "8px 0 0 8px",
                          fontWeight: 600,
                          fontSize: "13px",
                          boxShadow: "0 4px 12px rgba(0,0,0,0.18)",
                        }}
                      >
                        {simTarget} ⇄
                      </div>
                    </div>
                  </Box>
                  <Text as="p" variant="bodySm" tone="subdued">
                    Enable <strong>LocalPrice FX Dock</strong> under{" "}
                    <strong>Online Store → Themes → Customize → App embeds</strong>.
                  </Text>
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    Conversion Simulator
                  </Text>
                  <Select
                    label="Target currency"
                    options={cfg.allowedList.map((code) => ({
                      label: code,
                      value: code,
                    }))}
                    value={simTarget}
                    onChange={setSimTarget}
                  />
                  <TextField
                    label={`Test price (${storeCurrency})`}
                    type="number"
                    value={simInputPrice}
                    onChange={setSimInputPrice}
                    autoComplete="off"
                  />
                  <Box
                    padding="300"
                    background="bg-surface-secondary"
                    borderRadius="200"
                  >
                    <InlineStack align="space-between" blockAlign="center">
                      <Text as="span" tone="subdued">
                        Storefront display:
                      </Text>
                      <Text as="span" variant="headingMd">
                        {simulatedOutput}
                      </Text>
                    </InlineStack>
                  </Box>
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>
        </Layout>

        {/* 底部店铺真实商品换算对照表 */}
        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Store Product Conversion Table ({storeCurrency} → {simTarget})
            </Text>
            {tableRows.length === 0 ? (
              <Text as="p" tone="subdued">
                No products found in this store yet.
              </Text>
            ) : (
              <DataTable
                columnContentTypes={["text", "numeric", "numeric"]}
                headings={[
                  "Product",
                  `Original (${storeCurrency})`,
                  `Converted (${simTarget})`,
                ]}
                rows={tableRows}
              />
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}
