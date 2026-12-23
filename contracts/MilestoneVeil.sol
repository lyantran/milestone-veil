// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, euint128, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Minimal ERC-7984 surface MilestoneVeil needs.
/// @dev On BNB Smart Chain testnet this is Zama's official cUSDCMock
///      (0xbD875FBC6048461f703691793049Da082CeF9e78). No cUSDT wrapper
///      exists on BSC testnet yet, so the demo settles in cUSDC mock.
///      ERC-7984 transfers never revert on insufficient balance: they
///      silently move zero (all-or-nothing implementations) or a capped
///      amount, and return the amount that actually moved. Every
///      accounting update below therefore uses the returned `transferred`
///      handle, never the requested amount.
interface IConfidentialToken {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialTransferFrom(address from, address to, euint64 amount)
        external
        returns (euint64 transferred);
    function confidentialBalanceOf(address account) external view returns (euint64);
    function isOperator(address holder, address spender) external view returns (bool);
}

/// @title MilestoneVeil
/// @notice Confidential grant vault for builders.
///         The public sees grant progress, milestone titles and approval
///         history. The public never sees the budget, any milestone amount,
///         the split, or the builder balance: every amount is an FHE
///         ciphertext (euint64) computed onchain by the Zama Protocol.
/// @dev Distinctive core: a branchless solvency gate. Approving a milestone
///      homomorphically checks `amount <= remaining` and pays
///      `select(sufficient, amount, 0)`. An over-budget approval therefore
///      settles as an encrypted zero instead of reverting, so the chain
///      never leaks whether the vault could afford the milestone.
///      A separate public solvency proof exposes only one boolean
///      (allocated <= budget) through KMS public decryption.
///
///      Solvency is backed by real escrow, not by a declared number:
///      createGrant pulls the encrypted budget from the funder with
///      confidentialTransferFrom (the funder must first setOperator this
///      vault for a short window) and records the amount that actually
///      arrived as the budget. An unfunded or underfunded grant can
///      therefore never pay out of another grant's escrow, and
///      `allocated + remaining == budget == escrowed` holds per grant.
///      Approvals and refunds likewise book the token's returned
///      `transferred` amount, so a silent shortfall at the token layer
///      can never inflate `allocated` beyond what the builder received.
///
///      Five roles, pairwise separated where it matters: funder, builder
///      and reviewer must be distinct addresses (the builder can never
///      approve their own milestone, the reviewer never holds decrypt
///      rights), an auditor must differ from all three and receives the
///      budget handle only, and the public sees progress plus finalized
///      proof booleans. Holding two roles in one address would merge
///      their ACL visibility, so the contract rejects it instead of
///      silently weakening the matrix.
contract MilestoneVeil is ZamaBscConfig {
    enum MilestoneStatus {
        Pending,
        Approved,
        Rejected
    }

    struct Grant {
        address funder;
        address builder;
        address reviewer;
        string title;
        euint64 budget; // encrypted escrow actually received, funder + auditor (selective) only
        euint64 remaining; // encrypted, contract only, distinct handle from budget
        euint64 allocated; // encrypted, contract only
        euint64 refund; // encrypted amount actually refunded on cancel, funder only
        uint64 createdAt;
        bool solvencyProofRequested;
        bool solvent; // public boolean, set only via KMS proof bound to solvencyHandle
        bool solventKnown;
        bool cancelled;
        bool utilizationKnown;
        bool utilizationReached;
        uint16 utilizationThresholdBps;
        bytes32 solvencyHandle; // pending proof handle, zero when none is pending
        bytes32 utilizationHandle; // pending proof handle, zero when none is pending
    }

    struct Milestone {
        uint256 grantId;
        string title;
        bytes32 evidenceHash; // hash of offchain evidence, never the amount
        euint64 amount; // encrypted, builder only
        euint64 payout; // encrypted amount actually transferred, builder only, set on approval
        MilestoneStatus status;
        uint64 decidedAt;
        bool appealed;
    }

    uint256 public constant MAX_TITLE_BYTES = 128;
    uint256 public constant MAX_PAGE_SIZE = 100;

    IConfidentialToken public immutable token;

    Grant[] private _grants;
    Milestone[] private _milestones;
    mapping(uint256 => uint256[]) private _grantMilestones;
    mapping(uint256 => mapping(address => bool)) public auditorGranted;

    // Events deliberately carry no amounts, handles of amounts, or splits.
    event GrantCreated(uint256 indexed grantId, address indexed funder, address indexed builder, string title);
    event MilestoneAdded(uint256 indexed grantId, uint256 indexed milestoneId, string title, bytes32 evidenceHash);
    event MilestoneDecided(uint256 indexed grantId, uint256 indexed milestoneId, MilestoneStatus status, uint64 decidedAt);
    event AuditorGranted(uint256 indexed grantId, address indexed auditor);
    event SolvencyProofRequested(uint256 indexed grantId);
    event SolvencyProven(uint256 indexed grantId, bool solvent);
    event EvidenceSubmitted(uint256 indexed milestoneId, bytes32 evidenceHash);
    event MilestoneAppealed(uint256 indexed milestoneId, bytes32 evidenceHash);
    event ReviewerRotated(uint256 indexed grantId, address indexed reviewer);
    event GrantCancelled(uint256 indexed grantId);
    event UtilizationProofRequested(uint256 indexed grantId, uint16 thresholdBps);
    event UtilizationProven(uint256 indexed grantId, uint16 thresholdBps, bool reached);

    error NotFunder();
    error NotReviewer();
    error BadGrant();
    error BadMilestone();
    error AlreadyDecided();
    error ZeroAddress();
    error NotBuilder();
    error GrantCancelledError();
    error AlreadyAppealed();
    error BadThreshold();
    error RoleConflict();
    error OperatorNotSet();
    error EmptyTitle();
    error TitleTooLong();
    error EmptyEvidence();
    error AuditorAlreadyGranted();
    error ProofNotRequested();
    error ProofHandleMismatch();
    error ProofAlreadyPending();

    constructor(address confidentialToken) {
        if (confidentialToken == address(0)) revert ZeroAddress();
        token = IConfidentialToken(confidentialToken);
    }

    /// @notice Create a grant and escrow its encrypted budget in one step.
    /// @dev The funder must first call token.setOperator(address(this), until)
    ///      with a short expiry and should revoke it (setOperator with a past
    ///      timestamp) right after creation: ERC-7984 operators have no
    ///      per-call amount cap while authorized. The recorded budget is the
    ///      amount the token actually transferred into the vault, so if the
    ///      funder balance cannot cover the requested budget the escrow (and
    ///      budget) settles as encrypted zero or a capped amount instead of
    ///      reverting. The funder must decrypt the budget handle after
    ///      creation to confirm the escrow landed before adding milestones.
    ///      The budget handle is ACL-granted to the funder only.
    function createGrant(
        address builder,
        address reviewer,
        string calldata title,
        externalEuint64 encryptedBudget,
        bytes calldata inputProof
    ) external returns (uint256 grantId) {
        if (builder == address(0) || reviewer == address(0)) revert ZeroAddress();
        _checkTitle(title);
        // Pairwise role separation: one address holding two roles would merge
        // their ACL visibility and let a builder approve their own payout.
        if (builder == reviewer || builder == msg.sender || reviewer == msg.sender) revert RoleConflict();
        if (builder == address(this) || reviewer == address(this)) revert RoleConflict();
        if (builder == address(token) || reviewer == address(token)) revert RoleConflict();
        if (!token.isOperator(msg.sender, address(this))) revert OperatorNotSet();

        euint64 requested = FHE.fromExternal(encryptedBudget, inputProof);

        grantId = _grants.length;
        Grant storage g = _grants.push();
        g.funder = msg.sender;
        g.builder = builder;
        g.reviewer = reviewer;
        g.title = title;
        g.createdAt = uint64(block.timestamp);

        // Pull the escrow. Book only what actually arrived.
        FHE.allowThis(requested);
        FHE.allowTransient(requested, address(token));
        euint64 escrowed = token.confidentialTransferFrom(msg.sender, address(this), requested);

        g.budget = escrowed;
        // Distinct handle so the funder/auditor budget ACL never doubles as a
        // remaining-balance ACL, even before the first approval.
        g.remaining = FHE.add(escrowed, FHE.asEuint64(0));
        g.allocated = FHE.asEuint64(0);

        FHE.allowThis(g.budget);
        FHE.allow(g.budget, msg.sender);
        FHE.allowThis(g.remaining);
        FHE.allowThis(g.allocated);

        emit GrantCreated(grantId, msg.sender, builder, title);
    }

    /// @notice Add a milestone with an encrypted amount. Funder only.
    /// @dev The amount is ACL-granted to the builder only, so the builder
    ///      can decrypt what they will earn; the reviewer judges the work,
    ///      not the price, and never receives decrypt rights.
    function addMilestone(
        uint256 grantId,
        string calldata title,
        bytes32 evidenceHash,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (uint256 milestoneId) {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (g.cancelled) revert GrantCancelledError();
        _checkTitle(title);
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);

        milestoneId = _milestones.length;
        Milestone storage m = _milestones.push();
        m.grantId = grantId;
        m.title = title;
        m.evidenceHash = evidenceHash;
        m.amount = amount;
        m.status = MilestoneStatus.Pending;

        FHE.allowThis(m.amount);
        FHE.allow(m.amount, g.builder);

        _grantMilestones[grantId].push(milestoneId);
        emit MilestoneAdded(grantId, milestoneId, title, evidenceHash);
    }

    /// @notice Reviewer approves: branchless solvency gate + confidential payout.
    /// @dev If the encrypted amount exceeds the encrypted remainder, the
    ///      payout is an encrypted zero and the remainder is untouched.
    ///      No revert, no event difference: affordability stays private.
    ///      Accounting books the amount the token actually transferred, so
    ///      a token-layer shortfall leaves the unpaid part in `remaining`
    ///      instead of inflating `allocated` beyond the builder's receipt.
    function approveMilestone(uint256 milestoneId) external {
        Milestone storage m = _milestone(milestoneId);
        Grant storage g = _grants[m.grantId];
        if (msg.sender != g.reviewer) revert NotReviewer();
        if (g.cancelled) revert GrantCancelledError();
        if (m.status != MilestoneStatus.Pending) revert AlreadyDecided();

        // Effects before the external token call: a reentrant approval of the
        // same milestone finds it already decided.
        m.status = MilestoneStatus.Approved;
        m.decidedAt = uint64(block.timestamp);
        _invalidateProofs(g);

        ebool sufficient = FHE.le(m.amount, g.remaining);
        euint64 payout = FHE.select(sufficient, m.amount, FHE.asEuint64(0));

        FHE.allowThis(payout);
        FHE.allowTransient(payout, address(token));
        euint64 transferred = token.confidentialTransfer(g.builder, payout);

        g.remaining = FHE.sub(g.remaining, transferred);
        g.allocated = FHE.add(g.allocated, transferred);
        FHE.allowThis(g.remaining);
        FHE.allowThis(g.allocated);

        FHE.allowThis(transferred);
        FHE.allow(transferred, g.builder);
        m.payout = transferred;

        emit MilestoneDecided(m.grantId, milestoneId, MilestoneStatus.Approved, m.decidedAt);
    }

    function rejectMilestone(uint256 milestoneId) external {
        Milestone storage m = _milestone(milestoneId);
        Grant storage g = _grants[m.grantId];
        if (msg.sender != g.reviewer) revert NotReviewer();
        if (g.cancelled) revert GrantCancelledError();
        if (m.status != MilestoneStatus.Pending) revert AlreadyDecided();
        m.status = MilestoneStatus.Rejected;
        m.decidedAt = uint64(block.timestamp);
        emit MilestoneDecided(m.grantId, milestoneId, MilestoneStatus.Rejected, m.decidedAt);
    }

    /// @notice Builder attaches or refreshes public evidence for a pending
    ///         milestone. Evidence is a hash only; amounts stay sealed.
    function submitEvidence(uint256 milestoneId, bytes32 evidenceHash) external {
        Milestone storage m = _milestone(milestoneId);
        Grant storage g = _grants[m.grantId];
        if (msg.sender != g.builder) revert NotBuilder();
        if (g.cancelled) revert GrantCancelledError();
        if (m.status != MilestoneStatus.Pending) revert AlreadyDecided();
        if (evidenceHash == bytes32(0)) revert EmptyEvidence();
        m.evidenceHash = evidenceHash;
        emit EvidenceSubmitted(milestoneId, evidenceHash);
    }

    /// @notice One fair appeal: a rejected milestone returns to Pending with
    ///         fresh evidence. The sealed amount never changes, so appeal
    ///         cannot become a price renegotiation channel.
    function appealMilestone(uint256 milestoneId, bytes32 evidenceHash) external {
        Milestone storage m = _milestone(milestoneId);
        Grant storage g = _grants[m.grantId];
        if (msg.sender != g.builder) revert NotBuilder();
        if (g.cancelled) revert GrantCancelledError();
        if (m.status != MilestoneStatus.Rejected) revert AlreadyDecided();
        if (m.appealed) revert AlreadyAppealed();
        if (evidenceHash == bytes32(0)) revert EmptyEvidence();
        m.appealed = true;
        m.status = MilestoneStatus.Pending;
        m.decidedAt = 0;
        m.evidenceHash = evidenceHash;
        emit MilestoneAppealed(milestoneId, evidenceHash);
    }

    /// @notice Funder can rotate the reviewer. Rotation grants no decrypt
    ///         rights: the new reviewer still judges work, not price, and
    ///         can be neither the builder nor the funder.
    function rotateReviewer(uint256 grantId, address reviewer) external {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (g.cancelled) revert GrantCancelledError();
        if (reviewer == address(0)) revert ZeroAddress();
        if (reviewer == g.reviewer) return; // idempotent no-op
        if (reviewer == g.builder || reviewer == g.funder) revert RoleConflict();
        if (reviewer == address(this) || reviewer == address(token)) revert RoleConflict();
        g.reviewer = reviewer;
        emit ReviewerRotated(grantId, reviewer);
    }

    /// @notice Cancel a grant and confidentially refund the encrypted
    ///         remainder to the funder. The refund amount stays sealed;
    ///         only the cancellation itself is public. The funder receives
    ///         decrypt rights to the amount actually transferred back, not
    ///         to the internal remaining handle.
    function cancelGrant(uint256 grantId) external {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (g.cancelled) revert GrantCancelledError();
        g.cancelled = true;
        _invalidateProofs(g);

        euint64 refundRequested = g.remaining;
        g.remaining = FHE.asEuint64(0);
        FHE.allowThis(g.remaining);

        FHE.allowThis(refundRequested);
        FHE.allowTransient(refundRequested, address(token));
        euint64 transferred = token.confidentialTransfer(g.funder, refundRequested);
        FHE.allowThis(transferred);
        FHE.allow(transferred, g.funder);
        g.refund = transferred;

        emit GrantCancelled(grantId);
    }

    /// @notice Public utilization band proof: reveals only whether allocated
    ///         funds reached a coarse threshold share of the sealed budget.
    /// @dev Funder only, and only coarse bands (25/50/75/100 percent):
    ///      permissionless fine-grained thresholds would let anyone binary
    ///      search the allocated/budget ratio to basis-point precision.
    ///      Cross multiplication in euint128 keeps the comparison fully
    ///      homomorphic without euint64 overflow near the ceiling:
    ///      allocated * 10000 >= budget * thresholdBps. A zero-budget grant
    ///      reports not-reached instead of a vacuous 0 >= 0.
    function requestUtilizationProof(uint256 grantId, uint16 thresholdBps) external returns (bytes32 handle) {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (thresholdBps == 0 || thresholdBps > 10000 || thresholdBps % 2500 != 0) revert BadThreshold();
        if (g.utilizationHandle != bytes32(0)) {
            if (g.utilizationThresholdBps == thresholdBps) return g.utilizationHandle;
            revert ProofAlreadyPending();
        }
        euint128 lhs = FHE.mul(FHE.asEuint128(g.allocated), uint128(10000));
        euint128 rhs = FHE.mul(FHE.asEuint128(g.budget), uint128(thresholdBps));
        ebool reached = FHE.and(FHE.ge(lhs, rhs), FHE.gt(g.budget, uint64(0)));
        FHE.allowThis(reached);
        FHE.makePubliclyDecryptable(reached);
        g.utilizationThresholdBps = thresholdBps;
        g.utilizationHandle = ebool.unwrap(reached);
        emit UtilizationProofRequested(grantId, thresholdBps);
        return g.utilizationHandle;
    }

    /// @notice Finalize the utilization proof. The KMS proof must be for the
    ///         exact handle this grant requested; a valid proof for any
    ///         other handle (another grant, another threshold, a replay)
    ///         is rejected, and finalizing consumes the pending handle.
    function finalizeUtilizationProof(
        uint256 grantId,
        bytes32[] calldata handlesList,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Grant storage g = _grant(grantId);
        _checkPendingHandle(g.utilizationHandle, handlesList);
        FHE.checkSignatures(handlesList, abiEncodedCleartexts, decryptionProof);
        g.utilizationReached = abi.decode(abiEncodedCleartexts, (bool));
        g.utilizationKnown = true;
        g.utilizationHandle = bytes32(0);
        emit UtilizationProven(grantId, g.utilizationThresholdBps, g.utilizationReached);
    }

    /// @notice Selective disclosure: funder grants an auditor decrypt rights
    ///         to the budget handle only. Milestone amounts stay builder-only.
    /// @dev ACL grants cannot be revoked, so this is permanent for the budget
    ///      handle and is rejected for anyone already holding another role
    ///      on the grant. Granting the same auditor twice reverts.
    function grantAuditor(uint256 grantId, address auditor) external {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (auditor == address(0)) revert ZeroAddress();
        if (auditor == g.funder || auditor == g.builder || auditor == g.reviewer) revert RoleConflict();
        if (auditor == address(this) || auditor == address(token)) revert RoleConflict();
        if (auditorGranted[grantId][auditor]) revert AuditorAlreadyGranted();
        auditorGranted[grantId][auditor] = true;
        FHE.allow(g.budget, auditor);
        emit AuditorGranted(grantId, auditor);
    }

    /// @notice Request the public solvency proof: only the boolean
    ///         `allocated <= budget` becomes publicly decryptable. Anyone may
    ///         request it; a second request while one is pending returns the
    ///         same handle instead of overwriting it.
    function requestSolvencyProof(uint256 grantId) external returns (bytes32 handle) {
        Grant storage g = _grant(grantId);
        if (g.solvencyHandle != bytes32(0)) return g.solvencyHandle;
        ebool solvent = FHE.le(g.allocated, g.budget);
        FHE.allowThis(solvent);
        FHE.makePubliclyDecryptable(solvent);
        g.solvencyProofRequested = true;
        g.solvencyHandle = ebool.unwrap(solvent);
        emit SolvencyProofRequested(grantId);
        return g.solvencyHandle;
    }

    /// @notice Finalize the solvency proof with the KMS decryption proof
    ///         obtained offchain via the Zama relayer publicDecrypt flow.
    ///         Bound to the exact handle requested for this grant and
    ///         consumed on use, so proofs cannot be replayed or transplanted
    ///         between grants.
    function finalizeSolvencyProof(
        uint256 grantId,
        bytes32[] calldata handlesList,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Grant storage g = _grant(grantId);
        _checkPendingHandle(g.solvencyHandle, handlesList);
        FHE.checkSignatures(handlesList, abiEncodedCleartexts, decryptionProof);
        g.solvent = abi.decode(abiEncodedCleartexts, (bool));
        g.solventKnown = true;
        g.solvencyHandle = bytes32(0);
        g.solvencyProofRequested = false;
        emit SolvencyProven(grantId, g.solvent);
    }

    // ---- Public views: progress only, never amounts ----
    function grantCount() external view returns (uint256) {
        return _grants.length;
    }

    function milestoneCount() external view returns (uint256) {
        return _milestones.length;
    }

    function getGrant(uint256 grantId)
        external
        view
        returns (
            address funder,
            address builder,
            address reviewer,
            string memory title,
            uint64 createdAt,
            bool solventKnown,
            bool solvent,
            uint256 milestones,
            bool cancelled,
            bool utilizationKnown,
            bool utilizationReached,
            uint16 utilizationThresholdBps
        )
    {
        Grant storage g = _grant(grantId);
        return (
            g.funder,
            g.builder,
            g.reviewer,
            g.title,
            g.createdAt,
            g.solventKnown,
            g.solvent,
            _grantMilestones[grantId].length,
            g.cancelled,
            g.utilizationKnown,
            g.utilizationReached,
            g.utilizationThresholdBps
        );
    }

    function getMilestone(uint256 milestoneId)
        external
        view
        returns (
            uint256 grantId,
            string memory title,
            bytes32 evidenceHash,
            MilestoneStatus status,
            uint64 decidedAt,
            bool appealed
        )
    {
        Milestone storage m = _milestone(milestoneId);
        return (m.grantId, m.title, m.evidenceHash, m.status, m.decidedAt, m.appealed);
    }

    /// @notice All milestone ids of a grant. Unbounded: prefer the paged
    ///         variant for grants with many milestones.
    function grantMilestoneIds(uint256 grantId) external view returns (uint256[] memory) {
        _grant(grantId);
        return _grantMilestones[grantId];
    }

    function grantMilestoneIdsPage(uint256 grantId, uint256 offset, uint256 limit)
        external
        view
        returns (uint256[] memory page)
    {
        _grant(grantId);
        uint256[] storage ids = _grantMilestones[grantId];
        if (offset >= ids.length || limit == 0) return new uint256[](0);
        if (limit > MAX_PAGE_SIZE) limit = MAX_PAGE_SIZE;
        uint256 end = offset + limit;
        if (end > ids.length) end = ids.length;
        page = new uint256[](end - offset);
        for (uint256 i = offset; i < end; i++) {
            page[i - offset] = ids[i];
        }
    }

    // ---- Handle views for authorized offchain decryption (ACL enforced by KMS) ----
    function budgetHandle(uint256 grantId) external view returns (bytes32) {
        return euint64.unwrap(_grant(grantId).budget);
    }

    /// @notice Handle of the refund actually transferred on cancel.
    ///         Zero handle before cancellation. Funder ACL only.
    function refundHandle(uint256 grantId) external view returns (bytes32) {
        return euint64.unwrap(_grant(grantId).refund);
    }

    function milestoneAmountHandle(uint256 milestoneId) external view returns (bytes32) {
        return euint64.unwrap(_milestone(milestoneId).amount);
    }

    function milestonePayoutHandle(uint256 milestoneId) external view returns (bytes32) {
        return euint64.unwrap(_milestone(milestoneId).payout);
    }

    /// @notice Pending proof handles, so a frontend can resume the
    ///         publicDecrypt + finalize flow after a reload. These booleans
    ///         are intended for public decryption; zero means none pending.
    function solvencyProofHandle(uint256 grantId) external view returns (bytes32) {
        return _grant(grantId).solvencyHandle;
    }

    function utilizationProofHandle(uint256 grantId) external view returns (bytes32) {
        return _grant(grantId).utilizationHandle;
    }

    /// @dev Any state change that moves allocated/remaining makes earlier
    ///      proof booleans stale and voids pending handles, so the public
    ///      never reads a snapshot as if it were current.
    function _invalidateProofs(Grant storage g) internal {
        g.solventKnown = false;
        g.solvent = false;
        g.solvencyProofRequested = false;
        g.solvencyHandle = bytes32(0);
        g.utilizationKnown = false;
        g.utilizationReached = false;
        g.utilizationThresholdBps = 0;
        g.utilizationHandle = bytes32(0);
    }

    function _checkPendingHandle(bytes32 pending, bytes32[] calldata handlesList) internal pure {
        if (pending == bytes32(0)) revert ProofNotRequested();
        if (handlesList.length != 1 || handlesList[0] != pending) revert ProofHandleMismatch();
    }

    function _checkTitle(string calldata title) internal pure {
        uint256 len = bytes(title).length;
        if (len == 0) revert EmptyTitle();
        if (len > MAX_TITLE_BYTES) revert TitleTooLong();
    }

    function _grant(uint256 grantId) internal view returns (Grant storage) {
        if (grantId >= _grants.length) revert BadGrant();
        return _grants[grantId];
    }

    function _milestone(uint256 milestoneId) internal view returns (Milestone storage) {
        if (milestoneId >= _milestones.length) revert BadMilestone();
        return _milestones[milestoneId];
    }
}
