import { defineDashboardExtension } from "@vendure/dashboard"
import { TlyPayBanner } from "./banner"
import { TlyPayOrderBlock } from "./order-block"
import { TlyPayPage } from "./page"
import { PAGE_PATH } from "./use-connect"

/**
 * TLY Pay Dashboard extension: the TLY Pay page under Sales (Orders and Settings), the onboarding
 * banner on the Insights page and a TLY Pay block on the Order detail page.
 */
defineDashboardExtension({
  routes: [{
    path: PAGE_PATH,
    navMenuItem: { sectionId: "sales", id: "tly-pay", title: "TLY Pay" },
    loader: () => ({ breadcrumb: "TLY Pay" }),
    component: () => <TlyPayPage />,
  }],
  pageBlocks: [
    {
      id: "tly-pay-onboarding",
      location: { pageId: "insights", column: "full", position: { blockId: "widgets", order: "before" } },
      component: () => <TlyPayBanner />,
      requiresPermission: "ReadSettings",
    },
    {
      id: "tly-pay-order",
      title: "TLY Pay",
      location: { pageId: "order-detail", column: "side", position: { blockId: "customer", order: "after" } },
      component: ({ context }) => <TlyPayOrderBlock orderCode={(context.entity as { code?: string } | undefined)?.code} />,
      requiresPermission: "ReadOrder",
    },
  ],
})
