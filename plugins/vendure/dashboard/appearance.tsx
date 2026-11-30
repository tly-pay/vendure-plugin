import { Trans, useLingui } from "@lingui/react/macro"
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Label, Link, Switch } from "@vendure/dashboard"
import { useEffect, useState } from "react"
import { saveCheckoutAppearance, Status, syncCheckoutIcons } from "./api"
import { coinNameLabels, IconOption, listText, sameMarks, selectionNote, shownIcons, toggleMark } from "./logic"

type Props = {
  status: Status
  working: boolean
  run: (action: () => Promise<{ result: string }>) => Promise<void>
}

/** One coin of the picker: the whole tile is the label of a real checkbox. */
function CoinTile({ option, checked, hint, onChange }: { option: IconOption; checked: boolean; hint: string | undefined;
  onChange: (checked: boolean) => void }) {
  return (
    <label title={hint}
      className="group/coin relative flex h-[68px] w-[72px] cursor-pointer select-none flex-col items-center justify-center gap-1.5 rounded-lg border bg-background transition hover:border-foreground/40 hover:shadow-sm active:scale-[.97] has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:checked]:ring-1 has-[:checked]:ring-inset has-[:checked]:ring-primary has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary">
      <input type="checkbox" className="sr-only" value={option.mark} checked={checked}
        onChange={(event) => onChange(event.target.checked)} />
      <span aria-hidden="true"
        className="absolute -right-1.5 -top-1.5 grid size-[18px] scale-0 place-items-center rounded-full bg-primary text-primary-foreground ring-2 ring-background transition-transform group-has-[:checked]/coin:scale-100">
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
          className="size-2.5"><path d="M2.6 6.3 5 8.6l4.5-5" /></svg>
      </span>
      <img src={option.iconUrl} alt="" width={26} height={26} className="size-[26px]" />
      <span className="text-xs font-semibold leading-none tracking-wide text-muted-foreground group-has-[:checked]/coin:text-foreground">
        {option.label}
      </span>
    </label>
  )
}

/**
 * The payment method row as a storefront shows it from `tlyPayCheckout`: title, icons and, when shown,
 * the coin names. Vendure is headless and the plugin has no storefront of its own, so the row is drawn
 * here with a neutral default look instead of the storefront's theme. It is plain markup, so it needs
 * no fallback.
 */
function PreviewStage({ title, icons, coinNames }: { title: string; icons: IconOption[]; coinNames: string | null }) {
  return (
    <div className="relative flex flex-col justify-center rounded-lg bg-muted/50 px-5 pb-5 pt-9"
      style={{ backgroundImage: "radial-gradient(rgba(127, 127, 127, .22) 1px, transparent 1px)", backgroundSize: "14px 14px" }}>
      <span className="absolute left-3.5 top-2.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Trans>Preview</Trans>
      </span>
      <span className="absolute right-3.5 top-2.5 text-[11px] text-muted-foreground"><Trans>Default storefront look</Trans></span>
      <div className="mx-auto w-full max-w-[640px]">
        <div className="rounded border-[1.5px] border-neutral-900 bg-white px-4 py-3.5 text-[15px] text-neutral-900 shadow-sm">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <span aria-hidden="true" className="grid size-[18px] flex-none place-items-center rounded-full border-[1.5px] border-neutral-900">
              <span className="size-[9px] rounded-full bg-neutral-900" />
            </span>
            <span>{title}</span>
            <span className="ml-1 inline-flex min-h-[22px] flex-wrap gap-1">
              {icons.map((icon) => (
                <img key={icon.mark} src={icon.iconUrl} alt={icon.label} width={22} height={22} className="size-[22px]" />
              ))}
            </span>
          </div>
          {coinNames !== null && <div className="ml-7 mt-2.5 text-sm text-neutral-700">{coinNames}</div>}
        </div>
      </div>
    </div>
  )
}

/**
 * Checkout appearance panel of the Settings tab, from top to bottom: the preview of the payment method
 * row, one tile per coin in two groups (accepted by the TLY Pay Store or not), one note for the
 * selection, the collapsed text settings and the save and sync actions; or the empty state while the
 * Store accepts no coin. The controls update the preview at once and nothing is saved before Save
 * changes. The title is the native name of the Vendure payment method, so the panel shows it and links
 * to where it is edited instead of offering a second field.
 */
export function CheckoutAppearance({ status, working, run }: Props) {
  const { t } = useLingui()
  const options = status.checkoutIconOptions
  const [icons, setIcons] = useState<string[]>(status.checkoutIcons)
  const [names, setNames] = useState(status.checkoutCoinNames)
  const [syncing, setSyncing] = useState(false)

  // A sync or a new connection check may change the saved selection; the tiles then follow it.
  const savedIcons = status.checkoutIcons.join(",")
  useEffect(() => {
    setIcons(status.checkoutIcons)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedIcons])
  useEffect(() => setNames(status.checkoutCoinNames), [status.checkoutCoinNames])

  // The list is formatted in the language of the sentence around it, which may still be the English source.
  const listLocale = t({
    message: "en",
    context: "list format locale",
    comment: "BCP 47 tag of the language of this catalog; it formats the coin list of the sentence \"Pay with {list}.\"",
  })
  const title = status.paymentMethodId === null ? t`Crypto payment` : status.checkoutTitle
  const note = selectionNote(options, icons)
  const unaccepted = note !== null && note.kind === "unaccepted" ? listText(note.labels, listLocale) : ""
  const labels = coinNameLabels(options, icons)
  const list = listText(labels, listLocale)
  const sentence = labels.length === 0 ? t`Pay with supported crypto assets through TLY Pay Checkout.` : t`Pay with ${list}.`
  const dirty = !sameMarks(icons, status.checkoutIcons) || names !== status.checkoutCoinNames
  const groups = [
    { id: "accepted", title: t`Accepted by your TLY Pay store`, options: options.filter((option) => option.accepted) },
    { id: "other", title: t`Not enabled in your store yet`, options: options.filter((option) => !option.accepted) },
  ]

  const sync = async () => {
    setSyncing(true)
    try {
      await run(async () => {
        const done = await syncCheckoutIcons()
        // The synced selection replaces unsaved tile changes, also when it equals the one saved before.
        if (done.result === "checkout_icons_synced") setIcons(status.checkoutIcons)
        return done
      })
    } finally {
      setSyncing(false)
    }
  }

  return (
    <Card id="tly-pay-checkout-appearance">
      <CardHeader>
        <CardTitle><Trans>Checkout appearance</Trans></CardTitle>
        <CardDescription><Trans>Choose the coin icons customers see next to TLY Pay at checkout.</Trans></CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!options.some((option) => option.accepted) ? (
          <div className="flex items-center gap-3.5 rounded-lg bg-muted/50 p-4 text-sm text-muted-foreground">
            <span aria-hidden="true" className="inline-flex flex-none">
              {options.slice(0, 5).map((option, index) => (
                <img key={option.mark} src={option.iconUrl} alt="" width={24} height={24}
                  className={`size-6 rounded-full opacity-60 grayscale ring-2 ring-muted ${index === 0 ? "" : "-ml-1.5"}`} />
              ))}
            </span>
            <span><Trans>Connect TLY Pay to choose checkout icons.</Trans></span>
          </div>
        ) : (
          <>
            <PreviewStage title={title} icons={shownIcons(options, icons)} coinNames={names ? sentence : null} />

            <fieldset className="flex flex-wrap gap-x-9 gap-y-4">
              <legend className="sr-only"><Trans>Checkout icons</Trans></legend>
              {groups.filter((group) => group.options.length > 0).map((group) => (
                <div key={group.id} role="group" aria-labelledby={`tly-pay-appearance-group-${group.id}`}>
                  <p id={`tly-pay-appearance-group-${group.id}`} className="mb-2 flex items-center gap-1.5 text-xs font-semibold">
                    <span aria-hidden="true" className={group.id === "accepted"
                      ? "size-[7px] flex-none rounded-full bg-green-600"
                      : "size-[7px] flex-none rounded-full ring-[1.5px] ring-inset ring-muted-foreground/50"} />
                    {group.title}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {group.options.map((option) => (
                      <CoinTile key={option.mark} option={option} checked={icons.includes(option.mark)}
                        hint={option.mark === "usdt" ? t`USDT (also USDT0)` : undefined}
                        onChange={(checked) => setIcons((current) => toggleMark(current, option.mark, checked))} />
                    ))}
                  </div>
                </div>
              ))}
            </fieldset>

            <div aria-live="polite">
              {note !== null && note.kind === "unaccepted" && (
                <p className="flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
                  <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className="mt-0.5 size-[15px] flex-none">
                    <path d="M8 1.2 15 14H1L8 1.2Zm-.8 4.6v4h1.6v-4H7.2Zm0 5.4v1.6h1.6v-1.6H7.2Z" />
                  </svg>
                  <span>
                    {note.labels.length === 1
                      ? <Trans><b>{unaccepted}</b> isn't enabled in your TLY Pay store yet. Customers will see the icon but can't pay with it.</Trans>
                      : <Trans><b>{unaccepted}</b> aren't enabled in your TLY Pay store yet. Customers will see the icons but can't pay with them.</Trans>}
                    {status.consoleOrigin !== "" && (
                      <>{" "}<a className="whitespace-nowrap font-semibold underline" href={status.consoleOrigin} target="_blank"
                        rel="noopener noreferrer"><Trans>Enable in TLY Pay</Trans></a></>
                    )}
                  </span>
                </p>
              )}
              {note !== null && note.kind === "none" && (
                <p className="flex items-start gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"
                    className="mt-0.5 size-[15px] flex-none"><circle cx="8" cy="8" r="6.2" /><path d="M8 7.2v4M8 4.8v.6" /></svg>
                  <span><Trans>No icons selected. Checkout shows the title without coin icons.</Trans></span>
                </p>
              )}
            </div>

            <details className="group/text rounded-lg border">
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2.5 text-sm font-semibold hover:bg-muted/50 [&::-webkit-details-marker]:hidden">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                  aria-hidden="true" className="size-3.5 flex-none text-muted-foreground transition-transform group-open/text:rotate-90">
                  <path d="m6 3.5 4.5 4.5L6 12.5" />
                </svg>
                <span className="flex-none"><Trans>Customize text</Trans></span>
                <span className="ml-auto flex min-w-0 items-center gap-2 font-normal text-muted-foreground group-open/text:hidden">
                  <span className="truncate">{title}</span>
                  <span aria-hidden="true" className="size-1 flex-none rounded-full bg-muted-foreground/60" />
                  <span className="flex-none">{names ? t`coin names shown` : t`coin names hidden`}</span>
                </span>
              </summary>
              <div className="grid gap-4 pb-4 pl-[34px] pr-3.5 pt-1.5 text-sm">
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-semibold"><Trans>Title</Trans></span>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-medium">{title}</span>
                    {status.paymentMethodId !== null && (
                      <Link className="text-xs underline" to={`/payment-methods/${status.paymentMethodId}`}>
                        <Trans>Edit in Payment methods</Trans>
                      </Link>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {status.paymentMethodId !== null
                      ? <Trans>The title is the name of this Channel's TLY Pay payment method. Vendure shows that name wherever it lists the payment method.</Trans>
                      : <Trans>The title is the name of the TLY Pay payment method. Add the payment method above, then change its name under Settings &gt; Payment methods.</Trans>}
                  </span>
                </div>
                <Label className="flex cursor-pointer items-start gap-2.5 font-normal">
                  <Switch checked={names} aria-describedby="tly-pay-appearance-names-example"
                    onCheckedChange={(value: boolean) => setNames(value === true)} />
                  <span className="flex flex-col gap-0.5">
                    <span><Trans>Show coin names under the title</Trans></span>
                    <span id="tly-pay-appearance-names-example" className="text-xs text-muted-foreground"><Trans>Adds "{sentence}"</Trans></span>
                  </span>
                </Label>
              </div>
            </details>

            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5">
              <Button disabled={working || !dirty} onClick={() => void run(() => saveCheckoutAppearance(icons, names))}>
                <Trans>Save changes</Trans>
              </Button>
              <span role="status" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                {dirty && <><span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" /><Trans>Unsaved changes</Trans></>}
              </span>
              <Button variant="ghost" className="sm:ml-auto" disabled={working}
                title={t`Select exactly the coins your TLY Pay store accepts now`} onClick={() => void sync()}>
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
                  aria-hidden="true" className={syncing ? "size-3.5 animate-spin" : "size-3.5"}>
                  <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13.5 2.5v3h-3" />
                </svg>
                {syncing ? <Trans>Syncing...</Trans> : <Trans>Sync with TLY Pay store</Trans>}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
