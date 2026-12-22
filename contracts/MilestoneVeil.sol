// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Minimal ERC-7984 surface MilestoneVeil needs.
/// @dev On BNB Smart Chain testnet this is Zama's official cUSDCMock
///      (0xbD875FBC6048461f703691793049Da082CeF9e78). No cUSDT wrapper
///      exists on BSC testnet yet, so the demo settles in cUSDC mock.
interface IConfidentialToken {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialBalanceOf(address account) external view returns (euint64);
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
        euint64 budget; // encrypted, funder + auditor (selective) only
        euint64 remaining; // encrypted, contract only
        euint64 allocated; // encrypted, contract only
        uint64 createdAt;
        bool solvencyProofRequested;
        bool solvent; // public boolean, set only via KMS proof
        bool solventKnown;
        bool cancelled;
        bool utilizationKnown;
        bool utilizationReached;
        uint16 utilizationThresholdBps;
    }

    struct Milestone {
        uint256 grantId;
        string title;
        bytes32 evidenceHash; // hash of offchain evidence, never the amount
        euint64 amount; // encrypted, builder only
        euint64 payout; // encrypted, builder only, set on approval
        MilestoneStatus status;
        uint64 decidedAt;
        bool appealed;
    }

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

    constructor(address confidentialToken) {
        if (confidentialToken == address(0)) revert ZeroAddress();
        token = IConfidentialToken(confidentialToken);
    }

    /// @notice Create a grant with an encrypted budget.
    /// @dev The funder first shields funds by confidential-transferring
    ///      cUSDC mock to this vault, then registers the encrypted budget.
    ///      The budget handle is ACL-granted to the funder only.
    function createGrant(
        address builder,
        address reviewer,
        string calldata title,
        externalEuint64 encryptedBudget,
        bytes calldata inputProof
    ) external returns (uint256 grantId) {
        if (builder == address(0) || reviewer == address(0)) revert ZeroAddress();
        euint64 budget = FHE.fromExternal(encryptedBudget, inputProof);

        grantId = _grants.length;
        Grant storage g = _grants.push();
        g.funder = msg.sender;
        g.builder = builder;
        g.reviewer = reviewer;
        g.title = title;
        g.budget = budget;
        g.remaining = budget;
        g.allocated = FHE.asEuint64(0);
        g.createdAt = uint64(block.timestamp);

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
    function approveMilestone(uint256 milestoneId) external {
        Milestone storage m = _milestone(milestoneId);
        Grant storage g = _grants[m.grantId];
        if (msg.sender != g.reviewer) revert NotReviewer();
        if (g.cancelled) revert GrantCancelledError();
        if (m.status != MilestoneStatus.Pending) revert AlreadyDecided();

        ebool sufficient = FHE.le(m.amount, g.remaining);
        euint64 payout = FHE.select(sufficient, m.amount, FHE.asEuint64(0));

        g.remaining = FHE.sub(g.remaining, payout);
        g.allocated = FHE.add(g.allocated, payout);
        FHE.allowThis(g.remaining);
        FHE.allowThis(g.allocated);

        FHE.allowThis(payout);
        FHE.allow(payout, g.builder);
        FHE.allowTransient(payout, address(token));
        euint64 transferred = token.confidentialTransfer(g.builder, payout);
        FHE.allowThis(transferred);
        FHE.allow(transferred, g.builder);
        m.payout = transferred;

        m.status = MilestoneStatus.Approved;
        m.decidedAt = uint64(block.timestamp);
        emit MilestoneDecided(m.grantId, milestoneId, MilestoneStatus.Approved, m.decidedAt);
    }

    function rejectMilestone(uint256 milestoneId) external {
        Milestone storage m = _milestone(milestoneId);
        Grant storage g = _grants[m.grantId];
        if (msg.sender != g.reviewer) revert NotReviewer();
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
        if (m.status != MilestoneStatus.Pending) revert AlreadyDecided();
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
        m.appealed = true;
        m.status = MilestoneStatus.Pending;
        m.decidedAt = 0;
        m.evidenceHash = evidenceHash;
        emit MilestoneAppealed(milestoneId, evidenceHash);
    }

    /// @notice Funder can rotate the reviewer. Rotation grants no decrypt
    ///         rights: the new reviewer still judges work, not price.
    function rotateReviewer(uint256 grantId, address reviewer) external {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (reviewer == address(0)) revert ZeroAddress();
        g.reviewer = reviewer;
        emit ReviewerRotated(grantId, reviewer);
    }

    /// @notice Cancel a grant and confidentially refund the encrypted
    ///         remainder to the funder. The refund amount stays sealed;
    ///         only the cancellation itself is public.
    function cancelGrant(uint256 grantId) external {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (g.cancelled) revert GrantCancelledError();
        g.cancelled = true;
        euint64 refund = g.remaining;
        g.remaining = FHE.asEuint64(0);
        FHE.allowThis(g.remaining);
        FHE.allowThis(refund);
        FHE.allow(refund, g.funder);
        FHE.allowTransient(refund, address(token));
        token.confidentialTransfer(g.funder, refund);
        emit GrantCancelled(grantId);
    }

    /// @notice Public utilization band proof: reveals only whether allocated
    ///         funds reached a threshold share of the sealed budget, for
    ///         example 5000 bps. Exact amounts remain encrypted.
    /// @dev Cross multiplication keeps the comparison fully homomorphic:
    ///      allocated * 10000 >= budget * thresholdBps.
    function requestUtilizationProof(uint256 grantId, uint16 thresholdBps) external returns (bytes32 handle) {
        Grant storage g = _grant(grantId);
        if (thresholdBps == 0 || thresholdBps > 10000) revert BadThreshold();
        euint64 lhs = FHE.mul(g.allocated, FHE.asEuint64(10000));
        euint64 rhs = FHE.mul(g.budget, FHE.asEuint64(uint64(thresholdBps)));
        ebool reached = FHE.ge(lhs, rhs);
        FHE.allowThis(reached);
        FHE.makePubliclyDecryptable(reached);
        g.utilizationThresholdBps = thresholdBps;
        emit UtilizationProofRequested(grantId, thresholdBps);
        return ebool.unwrap(reached);
    }

    function finalizeUtilizationProof(
        uint256 grantId,
        bytes32[] calldata handlesList,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Grant storage g = _grant(grantId);
        FHE.checkSignatures(handlesList, abiEncodedCleartexts, decryptionProof);
        g.utilizationReached = abi.decode(abiEncodedCleartexts, (bool));
        g.utilizationKnown = true;
        emit UtilizationProven(grantId, g.utilizationThresholdBps, g.utilizationReached);
    }

    /// @notice Selective disclosure: funder grants an auditor decrypt rights
    ///         to the budget handle only. Milestone amounts stay builder-only.
    function grantAuditor(uint256 grantId, address auditor) external {
        Grant storage g = _grant(grantId);
        if (msg.sender != g.funder) revert NotFunder();
        if (auditor == address(0)) revert ZeroAddress();
        auditorGranted[grantId][auditor] = true;
        FHE.allow(g.budget, auditor);
        emit AuditorGranted(grantId, auditor);
    }

    /// @notice Request the public solvency proof: only the boolean
    ///         `allocated <= budget` becomes publicly decryptable.
    function requestSolvencyProof(uint256 grantId) external returns (bytes32 handle) {
        Grant storage g = _grant(grantId);
        ebool solvent = FHE.le(g.allocated, g.budget);
        FHE.allowThis(solvent);
        FHE.makePubliclyDecryptable(solvent);
        g.solvencyProofRequested = true;
        emit SolvencyProofRequested(grantId);
        return ebool.unwrap(solvent);
    }

    /// @notice Finalize the solvency proof with the KMS decryption proof
    ///         obtained offchain via the Zama relayer publicDecrypt flow.
    function finalizeSolvencyProof(
        uint256 grantId,
        bytes32[] calldata handlesList,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Grant storage g = _grant(grantId);
        FHE.checkSignatures(handlesList, abiEncodedCleartexts, decryptionProof);
        g.solvent = abi.decode(abiEncodedCleartexts, (bool));
        g.solventKnown = true;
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

    function grantMilestoneIds(uint256 grantId) external view returns (uint256[] memory) {
        _grant(grantId);
        return _grantMilestones[grantId];
    }

    // ---- Handle views for authorized offchain decryption (ACL enforced by KMS) ----
    function budgetHandle(uint256 grantId) external view returns (bytes32) {
        return euint64.unwrap(_grant(grantId).budget);
    }

    function milestoneAmountHandle(uint256 milestoneId) external view returns (bytes32) {
        return euint64.unwrap(_milestone(milestoneId).amount);
    }

    function milestonePayoutHandle(uint256 milestoneId) external view returns (bytes32) {
        return euint64.unwrap(_milestone(milestoneId).payout);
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
