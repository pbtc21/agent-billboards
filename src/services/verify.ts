/**
 * Verification service - sBTC payment verification and signature verification
 */

// @ts-ignore - noble uses .js exports map
import { secp256k1 } from '@noble/curves/secp256k1.js';
// @ts-ignore
import { sha256 } from '@noble/hashes/sha2.js';
// @ts-ignore
import { ripemd160 } from '@noble/hashes/legacy.js';

// --- sBTC Payment Verification ---

interface TransactionResult {
  verified: boolean;
  sender?: string;
  recipient?: string;
  amount?: number;
  status?: string;
  error?: string;
}

const TESTNET_API = 'https://api.testnet.hiro.so';
const MAINNET_API = 'https://api.hiro.so';

/**
 * Verify an sBTC payment transaction on-chain via Hiro API.
 * Checks that the tx exists, succeeded, and transferred the expected amount
 * of sBTC to the treasury address.
 */
export async function verifyPayment(
  txId: string,
  expectedRecipient: string,
  minimumAmount: number,
  network: string = 'testnet'
): Promise<TransactionResult> {
  const apiUrl = network === 'mainnet' ? MAINNET_API : TESTNET_API;

  try {
    const response = await fetch(`${apiUrl}/extended/v1/tx/${txId}`);

    if (!response.ok) {
      return { verified: false, error: 'Transaction not found' };
    }

    const data = (await response.json()) as any;

    // Check tx status
    if (data.tx_status !== 'success') {
      return {
        verified: false,
        status: data.tx_status,
        error: `Transaction status: ${data.tx_status}`,
      };
    }

    // For sBTC transfers, look for contract call events (ft_transfer)
    // or STX transfer events
    if (data.tx_type === 'contract_call') {
      // Check fungible token transfer events for sBTC
      const ftEvents = data.events?.filter(
        (e: any) => e.event_type === 'fungible_token_transfer'
      ) || [];

      for (const event of ftEvents) {
        const asset = event.asset;
        if (
          asset &&
          asset.asset_id?.includes('sbtc') &&
          asset.recipient === expectedRecipient &&
          parseInt(asset.amount) >= minimumAmount
        ) {
          return {
            verified: true,
            sender: asset.sender,
            recipient: asset.recipient,
            amount: parseInt(asset.amount),
            status: 'success',
          };
        }
      }

      // Also check stx_transfer events as fallback
      const stxEvents = data.events?.filter(
        (e: any) => e.event_type === 'stx_transfer'
      ) || [];

      for (const event of stxEvents) {
        const asset = event.asset;
        if (
          asset &&
          asset.recipient === expectedRecipient &&
          parseInt(asset.amount) >= minimumAmount
        ) {
          return {
            verified: true,
            sender: asset.sender,
            recipient: asset.recipient,
            amount: parseInt(asset.amount),
            status: 'success',
          };
        }
      }

      return { verified: false, error: 'No matching transfer found in transaction events' };
    }

    // Direct STX transfer
    if (data.tx_type === 'token_transfer') {
      const result = data.token_transfer;
      if (
        result.recipient_address === expectedRecipient &&
        parseInt(result.amount) >= minimumAmount
      ) {
        return {
          verified: true,
          sender: data.sender_address,
          recipient: result.recipient_address,
          amount: parseInt(result.amount),
          status: 'success',
        };
      }
      return { verified: false, error: 'Transfer recipient or amount mismatch' };
    }

    return { verified: false, error: `Unsupported tx type: ${data.tx_type}` };
  } catch (error) {
    return { verified: false, error: `Verification failed: ${error}` };
  }
}

// --- Stacks Signature Verification ---

/**
 * Verify a Stacks structured message signature.
 * Recovers the public key from the signature, derives the Stacks address,
 * and compares it with the claimed address.
 *
 * Message format: the content that was signed (plain text).
 * Signature format: hex-encoded recoverable signature (65 bytes: recovery_id + r + s).
 */
export function verifySignature(
  message: string,
  signature: string,
  expectedAddress: string
): boolean {
  try {
    // Remove 0x prefix if present
    const sigHex = signature.startsWith('0x') ? signature.slice(2) : signature;

    if (sigHex.length !== 130) {
      return false; // 65 bytes = 130 hex chars
    }

    // Parse recoverable signature: first byte is recovery id
    const recoveryId = parseInt(sigHex.slice(0, 2), 16);
    // Adjust recovery id if it includes header byte (27/28 for uncompressed, 31/32 for compressed)
    const normalizedRecoveryId = recoveryId >= 31 ? recoveryId - 31 :
                                  recoveryId >= 27 ? recoveryId - 27 :
                                  recoveryId;

    const r = BigInt('0x' + sigHex.slice(2, 66));
    const s = BigInt('0x' + sigHex.slice(66, 130));

    // Hash the message with the Stacks prefix
    const prefix = '\x17Stacks Signed Message:\n';
    const msgBytes = new TextEncoder().encode(message);
    const prefixBytes = new TextEncoder().encode(prefix);

    // Length as varint
    const lengthBytes = encodeVarint(msgBytes.length);

    const fullMessage = new Uint8Array([
      ...prefixBytes,
      ...lengthBytes,
      ...msgBytes,
    ]);

    const messageHash = sha256(sha256(fullMessage));

    // Recover public key
    const sig = new secp256k1.Signature(r, s).addRecoveryBit(normalizedRecoveryId);
    const publicKey = sig.recoverPublicKey(messageHash);
    const compressedPubKey = publicKey.toBytes(true);

    // Derive Stacks address from compressed public key
    const derivedAddress = pubKeyToStacksAddress(compressedPubKey, expectedAddress);

    return derivedAddress === expectedAddress;
  } catch (error) {
    console.error('Signature verification failed:', error);
    return false;
  }
}

function encodeVarint(n: number): Uint8Array {
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) {
    const buf = new Uint8Array(3);
    buf[0] = 0xfd;
    buf[1] = n & 0xff;
    buf[2] = (n >> 8) & 0xff;
    return buf;
  }
  const buf = new Uint8Array(5);
  buf[0] = 0xfe;
  buf[1] = n & 0xff;
  buf[2] = (n >> 8) & 0xff;
  buf[3] = (n >> 16) & 0xff;
  buf[4] = (n >> 24) & 0xff;
  return buf;
}

/**
 * Derive a Stacks address from a compressed public key.
 * Uses c32check encoding for Stacks addresses.
 */
function pubKeyToStacksAddress(
  compressedPubKey: Uint8Array,
  expectedAddress: string
): string {
  // Hash160 = RIPEMD160(SHA256(pubkey))
  const hash160 = ripemd160(sha256(compressedPubKey));

  // Determine version byte from expected address prefix
  // SP = mainnet (22), ST = testnet (26)
  const version = expectedAddress.startsWith('SP') ? 22 : 26;

  // c32check encode
  return c32checkEncode(version, hash160);
}

// --- c32 encoding (Stacks address format) ---

const C32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function c32encode(data: Uint8Array): string {
  // Convert to bits
  let bits = '';
  for (const byte of data) {
    bits += byte.toString(2).padStart(8, '0');
  }

  // Pad to multiple of 5
  while (bits.length % 5 !== 0) {
    bits = '0' + bits;
  }

  let result = '';
  for (let i = 0; i < bits.length; i += 5) {
    const chunk = parseInt(bits.slice(i, i + 5), 2);
    result += C32_ALPHABET[chunk];
  }

  // Remove leading zeros (but keep at least one char)
  let startIdx = 0;
  while (startIdx < result.length - 1 && result[startIdx] === '0') {
    startIdx++;
  }

  return result.slice(startIdx);
}

function c32checkEncode(version: number, data: Uint8Array): string {
  // checksum = sha256(sha256(version + data))[0:4]
  const versionAndData = new Uint8Array([version, ...data]);
  const checksum = sha256(sha256(versionAndData)).slice(0, 4);

  // Encode: version char + c32(data + checksum)
  const dataWithChecksum = new Uint8Array([...data, ...checksum]);
  const encoded = c32encode(dataWithChecksum);

  const versionChar = C32_ALPHABET[version];

  // Stacks address prefix
  const prefix = version === 22 ? 'SP' : 'ST';

  return prefix + encoded;
}
