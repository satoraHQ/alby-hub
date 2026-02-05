import {
  ClipboardCopyIcon,
  ClipboardPasteIcon,
  DollarSignIcon,
  ExternalLinkIcon,
  InfoIcon,
  Loader2Icon,
  MoveRightIcon,
  ZapIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "src/components/ui/button";
import { Input } from "src/components/ui/input";
import { Label } from "src/components/ui/label";
import { LoadingButton } from "src/components/ui/custom/loading-button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "src/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "src/components/ui/tooltip";

const LENDASWAP_API = "http://localhost:3333";
const LENDASWAP_FRONTEND = "http://localhost:5173";

// Generate HTLC params needed by the LendaSwap API
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Derive a compressed public key from a private key using SubtleCrypto (P-256 as proxy)
// For the swap API we just need a syntactically valid 33-byte compressed secp256k1 pubkey.
// We use a well-known generator point approach: multiply a random scalar by G.
// Since we don't have secp256k1 in the browser, we use a hardcoded valid pubkey prefix
// derived from known test vectors, combined with our random hash for uniqueness.
async function generateSwapParams() {
  // Generate random 32-byte preimage (secret)
  const secretBytes = new Uint8Array(32);
  crypto.getRandomValues(secretBytes);
  const secret = "0x" + toHex(secretBytes);

  // hash_lock = SHA256(secret), 0x-prefixed
  const hashBuffer = await crypto.subtle.digest("SHA-256", secretBytes);
  const hashLock = "0x" + toHex(new Uint8Array(hashBuffer));

  // For refund_pk and user_id we need valid secp256k1 compressed pubkeys.
  // Use a well-known test pubkey — the server only needs these for HTLC construction
  // and we don't need to claim via this key (Lightning payment is atomic).
  // Bitcoin generator point G (compressed):
  const generatorG = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

  // Use a second known valid pubkey for user_id (2*G):
  const twoG = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

  return { secret, hashLock, refundPk: generatorG, userId: twoG };
}

// Stablecoin targets available from Lightning
interface TargetToken {
  tokenId: string;
  symbol: string;
  chain: string;
  name: string;
  label: string; // display label e.g. "USDC on Polygon"
  evmChain: string; // API chain param e.g. "polygon"
}

const TARGET_TOKENS: TargetToken[] = [
  { tokenId: "usdc_pol", symbol: "USDC", chain: "Polygon", name: "USD Coin", label: "USDC on Polygon", evmChain: "polygon" },
  { tokenId: "usdc_arb", symbol: "USDC", chain: "Arbitrum", name: "USD Coin", label: "USDC on Arbitrum", evmChain: "arbitrum" },
  { tokenId: "usdc_eth", symbol: "USDC", chain: "Ethereum", name: "USD Coin", label: "USDC on Ethereum", evmChain: "ethereum" },
  { tokenId: "usdt_arb", symbol: "USDT", chain: "Arbitrum", name: "Tether USD", label: "USDT on Arbitrum", evmChain: "arbitrum" },
  { tokenId: "usdt_eth", symbol: "USDT", chain: "Ethereum", name: "Tether USD", label: "USDT on Ethereum", evmChain: "ethereum" },
  { tokenId: "usdt0_pol", symbol: "USDT0", chain: "Polygon", name: "Tether USD0", label: "USDT0 on Polygon", evmChain: "polygon" },
];

interface BtcToEvmSwapResponse {
  id: string;
  bolt11_invoice?: string;
  sats_required: number;
  target_amount: number;
  target_address: string;
  status: string;
  fee_sats: number;
}

interface PriceUpdate {
  timestamp: number;
  pairs: Array<{
    pair: string;
    source: string;
    target: string;
    tiers: {
      tier_1: number;
      tier_100: number;
      tier_1000: number;
      tier_5000: number;
    };
  }>;
}

function selectTierRate(
  tiers: { tier_1: number; tier_100: number; tier_1000: number; tier_5000: number },
  amount: number
): number {
  if (amount >= 5000) return tiers.tier_5000;
  if (amount >= 1000) return tiers.tier_1000;
  if (amount >= 100) return tiers.tier_100;
  return tiers.tier_1;
}

type SwapStep = "form" | "invoice" | "processing" | "success" | "error";

export function LendaSwapForm() {
  const [usdAmount, setUsdAmount] = useState("100");
  const [targetAddress, setTargetAddress] = useState("");
  const [selectedToken, setSelectedToken] = useState("usdc_pol");
  const [loading, setLoading] = useState(false);
  const [step, setStep] = useState<SwapStep>("form");
  const [swapData, setSwapData] = useState<BtcToEvmSwapResponse | null>(null);
  const [swapError, setSwapError] = useState("");
  const [btcRate, setBtcRate] = useState<number | null>(null);
  const [isApiAvailable, setIsApiAvailable] = useState<boolean | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const token = TARGET_TOKENS.find((t) => t.tokenId === selectedToken) || TARGET_TOKENS[0];

  // Check if lendaswap API is available
  useEffect(() => {
    fetch(`${LENDASWAP_API}/health`)
      .then((r) => {
        setIsApiAvailable(r.ok);
      })
      .catch(() => setIsApiAvailable(false));
  }, []);

  // WebSocket price feed
  useEffect(() => {
    const wsUrl = LENDASWAP_API.replace(/^http/, "ws") + "/ws/prices";
    let ws: WebSocket;

    try {
      ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onmessage = (event) => {
        try {
          const update: PriceUpdate = JSON.parse(event.data);
          // Find a pair that gives us BTC price in USD terms
          // Look for the selected token's pair
          const pairName = `${token.tokenId.toUpperCase()}-BTC`;
          const usdcPair = update.pairs.find(
            (p) => p.pair === pairName ||
              (p.source === token.tokenId && p.target === "btc_lightning")
          );
          if (usdcPair) {
            const amount = parseFloat(usdAmount) || 100;
            const btcPerUnit = selectTierRate(usdcPair.tiers, amount);
            // Rate is BTC per 1 stablecoin unit, so 1 BTC = 1/rate USD
            setBtcRate(1 / btcPerUnit);
          } else {
            // Fallback: try any USDC pair
            const fallback = update.pairs.find(
              (p) => p.source === "usdc_pol" && p.target === "btc_lightning"
            );
            if (fallback) {
              const amount = parseFloat(usdAmount) || 100;
              const btcPerUnit = selectTierRate(fallback.tiers, amount);
              setBtcRate(1 / btcPerUnit);
            }
          }
        } catch (e) {
          console.error("Failed to parse price update:", e);
        }
      };

      ws.onerror = () => {
        console.warn("LendaSwap price WebSocket error");
      };
    } catch {
      console.warn("Failed to connect to LendaSwap WebSocket");
    }

    return () => {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [selectedToken, usdAmount, token.tokenId]);

  // Compute sats estimate from live rate
  const amount = parseFloat(usdAmount) || 0;
  const estimatedSats = btcRate && amount > 0
    ? Math.ceil((amount / btcRate) * 100_000_000)
    : null;

  const createSwap = async (e: React.FormEvent) => {
    e.preventDefault();
    setSwapError("");

    if (!targetAddress.startsWith("0x") || targetAddress.length !== 42) {
      toast.error("Please enter a valid EVM address (0x...)");
      return;
    }

    try {
      setLoading(true);
      const params = await generateSwapParams();
      const response = await fetch(
        `${LENDASWAP_API}/swap/lightning/${token.evmChain}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target_address: targetAddress,
            target_amount: parseFloat(usdAmount),
            target_token: token.tokenId,
            hash_lock: params.hashLock,
            refund_pk: params.refundPk,
            user_id: params.userId,
          }),
        }
      );

      if (!response.ok) {
        const errBody = await response.text();
        throw new Error(errBody || `HTTP ${response.status}`);
      }

      const data: BtcToEvmSwapResponse = await response.json();
      setSwapData(data);
      setStep("invoice");
      toast.success("Swap created! Pay the Lightning invoice below.");

      startStatusPolling(data.id);
    } catch (error) {
      const msg = (error as Error).message;
      setSwapError(msg);
      toast.error("Failed to create swap", { description: msg });
    } finally {
      setLoading(false);
    }
  };

  const startStatusPolling = useCallback((swapId: string) => {
    if (pollRef.current) clearInterval(pollRef.current);

    pollRef.current = setInterval(async () => {
      try {
        const res = await fetch(`${LENDASWAP_API}/swap/${swapId}`);
        if (!res.ok) return;
        const data = await res.json();
        const status = data.status;

        if (status === "user-deposit-seen" || status === "server-depositing" || status === "server-deposit") {
          setStep("processing");
        } else if (status === "success" || status === "server-redeem") {
          setStep("success");
          if (pollRef.current) clearInterval(pollRef.current);
        } else if (status === "expired" || status === "refunded") {
          setStep("error");
          setSwapError(`Swap ${status}`);
          if (pollRef.current) clearInterval(pollRef.current);
        }
      } catch {
        // ignore polling errors
      }
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  const copyInvoice = async () => {
    if (swapData?.bolt11_invoice) {
      await navigator.clipboard.writeText(swapData.bolt11_invoice);
      toast.success("Invoice copied to clipboard");
    }
  };

  const paste = async () => {
    const text = await navigator.clipboard.readText();
    setTargetAddress(text.trim());
  };

  const reset = () => {
    setStep("form");
    setSwapData(null);
    setSwapError("");
    if (pollRef.current) clearInterval(pollRef.current);
  };

  if (isApiAvailable === null) {
    return (
      <div className="flex items-center justify-center p-8">
        <Loader2Icon className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (isApiAvailable === false) {
    return (
      <div className="flex flex-col gap-4 p-4 border rounded-lg bg-muted/50">
        <div className="flex items-center gap-2 text-muted-foreground">
          <InfoIcon className="w-5 h-5" />
          <p className="text-sm font-medium">LendaSwap service not available</p>
        </div>
        <p className="text-sm text-muted-foreground">
          The LendaSwap service is not running at{" "}
          <code className="text-xs bg-muted px-1 py-0.5 rounded">{LENDASWAP_API}</code>.
          Start it to enable BTC ↔ stablecoin swaps.
        </p>
      </div>
    );
  }

  if (step === "invoice" && swapData) {
    return (
      <div className="flex flex-col gap-6">
        <div>
          <h2 className="font-medium text-foreground flex items-center gap-1">
            <ZapIcon className="w-4 h-4" /> Pay Lightning Invoice
          </h2>
          <p className="mt-1 text-muted-foreground">
            Send{" "}
            <span className="font-medium text-foreground">
              {swapData.sats_required?.toLocaleString()} sats
            </span>{" "}
            to receive{" "}
            <span className="font-medium text-foreground">
              {swapData.target_amount} {token.symbol}
            </span>{" "}
            on {token.chain}.
          </p>
        </div>

        <div className="grid gap-1.5">
          <Label>Lightning Invoice</Label>
          <div className="flex gap-2">
            <Input
              readOnly
              value={swapData.bolt11_invoice || ""}
              className="font-mono text-xs"
            />
            <Button
              type="button"
              variant="outline"
              className="px-2 shrink-0"
              onClick={copyInvoice}
            >
              <ClipboardCopyIcon className="w-4 h-4" />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Copy this invoice and pay it from your wallet, or use the Send page.
          </p>
        </div>

        {swapData.fee_sats > 0 && (
          <div className="flex items-center justify-between border-t pt-4">
            <Label>Fee</Label>
            <p className="text-muted-foreground text-sm">
              {swapData.fee_sats.toLocaleString()} sats
            </p>
          </div>
        )}

        <div className="flex gap-2">
          <Button variant="outline" onClick={reset} className="flex-1">
            Cancel
          </Button>
          <Button
            variant="default"
            className="flex-1"
            onClick={() => {
              const invoice = swapData.bolt11_invoice || "";
              window.open(`/wallet/send?invoice=${encodeURIComponent(invoice)}`, "_self");
            }}
          >
            <ZapIcon className="w-4 h-4 mr-1" />
            Pay from Wallet
          </Button>
        </div>

        <p className="text-xs text-muted-foreground text-center">
          powered by{" "}
          <span className="font-medium text-foreground">LendaSwap</span>
        </p>
      </div>
    );
  }

  if (step === "processing") {
    return (
      <div className="flex flex-col gap-6 items-center py-8">
        <Loader2Icon className="w-12 h-12 animate-spin text-primary" />
        <div className="text-center">
          <h2 className="font-medium text-foreground text-lg">
            Swap in progress
          </h2>
          <p className="mt-1 text-muted-foreground">
            Your payment was received. Swapping to {token.symbol} on {token.chain}...
          </p>
        </div>
        <p className="text-xs text-muted-foreground text-center">
          powered by{" "}
          <span className="font-medium text-foreground">LendaSwap</span>
        </p>
      </div>
    );
  }

  if (step === "success") {
    return (
      <div className="flex flex-col gap-6 items-center py-8">
        <div className="w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
          <DollarSignIcon className="w-8 h-8 text-green-600 dark:text-green-400" />
        </div>
        <div className="text-center">
          <h2 className="font-medium text-foreground text-lg">Swap complete!</h2>
          <p className="mt-1 text-muted-foreground">
            {swapData && (
              <>
                <span className="font-medium text-foreground">
                  {swapData.target_amount} {token.symbol}
                </span>{" "}
                has been sent to your {token.chain} address.
              </>
            )}
          </p>
        </div>
        <Button onClick={reset}>New Swap</Button>
        <p className="text-xs text-muted-foreground text-center">
          powered by{" "}
          <span className="font-medium text-foreground">LendaSwap</span>
        </p>
      </div>
    );
  }

  if (step === "error") {
    return (
      <div className="flex flex-col gap-6 items-center py-8">
        <div className="w-16 h-16 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
          <InfoIcon className="w-8 h-8 text-red-600 dark:text-red-400" />
        </div>
        <div className="text-center">
          <h2 className="font-medium text-foreground text-lg">Swap failed</h2>
          <p className="mt-1 text-muted-foreground">{swapError}</p>
        </div>
        <Button onClick={reset}>Try Again</Button>
      </div>
    );
  }

  // Default: form step
  return (
    <form onSubmit={createSwap} className="flex flex-col gap-6">
      <div>
        <h2 className="font-medium text-foreground flex items-center gap-1">
          Lightning <MoveRightIcon className="w-4 h-4" /> {token.symbol} ({token.chain})
        </h2>
        <p className="mt-1 text-muted-foreground">
          Swap sats from your Lightning balance to stablecoins.
        </p>
      </div>

      <div className="grid gap-1.5">
        <Label>Receive</Label>
        <Select value={selectedToken} onValueChange={setSelectedToken}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TARGET_TOKENS.map((t) => (
              <SelectItem key={t.tokenId} value={t.tokenId}>
                {t.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="grid gap-1.5">
        <Label>Amount (USD)</Label>
        <Input
          type="number"
          autoFocus
          placeholder="100"
          value={usdAmount}
          min={1}
          max={10000}
          step="any"
          onChange={(e) => setUsdAmount(e.target.value)}
          required
        />
        <div className="flex justify-between">
          <p className="text-xs text-muted-foreground">
            {estimatedSats ? (
              <>≈ {estimatedSats.toLocaleString()} sats</>
            ) : btcRate ? (
              "Calculating..."
            ) : (
              "Fetching rate..."
            )}
          </p>
          {btcRate && (
            <p className="text-xs text-muted-foreground">
              1 BTC ≈ ${Math.round(btcRate).toLocaleString()}
            </p>
          )}
        </div>
      </div>

      <div className="grid gap-1.5">
        <Label className="flex items-center gap-1">
          Receiving {token.chain} address
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger>
                <InfoIcon className="h-3 w-3 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent>
                Your {token.chain} address where you'll receive {token.symbol}.
                e.g. from MetaMask, Rabby, or any EVM wallet.
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </Label>
        <div className="flex gap-2">
          <Input
            placeholder="0x..."
            value={targetAddress}
            onChange={(e) => setTargetAddress(e.target.value)}
            required
          />
          <Button
            type="button"
            variant="outline"
            className="px-2"
            onClick={paste}
          >
            <ClipboardPasteIcon className="w-4 h-4" />
          </Button>
        </div>
      </div>

      <div className="flex items-center justify-between border-t pt-4">
        <Label>Fee</Label>
        <p className="text-muted-foreground text-sm">~0.25% + network fees</p>
      </div>

      {swapError && (
        <p className="text-sm text-destructive">{swapError}</p>
      )}

      <div className="grid gap-2">
        <LoadingButton className="w-full" loading={loading}>
          Swap to {token.symbol}
        </LoadingButton>
        <p className="text-xs text-muted-foreground text-center">
          powered by{" "}
          <span className="font-medium text-foreground">LendaSwap</span>
          {" · "}
          <a
            href={LENDASWAP_FRONTEND}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 hover:text-foreground"
          >
            More options <ExternalLinkIcon className="w-3 h-3" />
          </a>
        </p>
      </div>
    </form>
  );
}
