// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "./Base.t.sol";
import "@onchain-id/solidity/contracts/Identity.sol";

/// @dev Adversarial helper: a contract that self-binds to the module and tries to
///      consume a live authorisation without being the token's compliance.
contract RogueCompliance {
    TransferAuthorizationModule private immutable _module;
    address private immutable _token;

    constructor(TransferAuthorizationModule module, address token) {
        _module = module;
        _token = token;
    }

    function getTokenBound() external view returns (address) {
        return _token;
    }

    function attack(address from, address to, uint256 amount) external {
        _module.bindCompliance(address(this));
        _module.moduleTransferAction(from, to, amount);
    }
}

contract PartATest is BaseTest {
    // -------------------------------------------------------------------------
    // Wiring
    // -------------------------------------------------------------------------
    function test_wiring_usesRealTREXContractsAndModule() public view {
        assertEq(address(token.identityRegistry()), address(identityRegistry));
        assertEq(address(token.compliance()), address(compliance));
        assertEq(token.name(), "Part A RWA Share");
        assertEq(token.symbol(), "PARTA");
        assertEq(token.decimals(), 0);
        assertEq(token.totalSupply(), 2 * SEED_BALANCE);

        address[] memory modules = compliance.getModules();
        assertEq(modules.length, 1);
        assertEq(modules[0], address(authorizationModule));
        assertTrue(compliance.isModuleBound(address(authorizationModule)));
        assertEq(authorizationModule.controller(), address(controller));
        assertEq(authorizationModule.backend(), backend);

        assertTrue(identityRegistry.isVerified(alice));
        assertTrue(identityRegistry.isVerified(bob));
        assertTrue(identityRegistry.isVerified(carol));
    }

    // -------------------------------------------------------------------------
    // R1 — authorisation binds token / sender / recipient / amount
    // -------------------------------------------------------------------------

    function test_R1_transferWithoutAuthorisationReverts() public {
        _expectHolderTransferReverts(alice, bob, 100);
    }

    function test_R1_authorisedTransferSettlesAndBindsTuple() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));

        assertEq(token.balanceOf(alice), SEED_BALANCE - 100);
        assertEq(token.balanceOf(bob), SEED_BALANCE + 100);

        (
            address authToken,
            address from,
            address to,
            uint256 amount,
            uint256 expiry,
            bool used,
            bool revoked,
            uint256 epoch
        ) = authorizationModule.getAuthorisation(id);
        assertEq(authToken, address(token));
        assertEq(from, alice);
        assertEq(to, bob);
        assertEq(amount, 100);
        assertEq(expiry, block.timestamp + 1 days);
        assertTrue(used);
        assertFalse(revoked);
        assertEq(epoch, 0);
        assertFalse(authorizationModule.isAuthorisationValid(id));
    }

    function test_R1_wrongRecipientRejected() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        _expectHolderTransferReverts(alice, carol, 100);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R1_wrongAmountRejected() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        _expectHolderTransferReverts(alice, bob, 101);
        _expectHolderTransferReverts(alice, bob, 99);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R1_wrongSenderRejected() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        _expectHolderTransferReverts(bob, alice, 100);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R1_authorisationForDifferentTokenRejected() public {
        address foreignToken = makeAddr("foreign-token");
        bytes32 id = keccak256("foreign-authorisation");
        vm.prank(backend);
        authorizationModule.issue(id, foreignToken, alice, bob, 100, block.timestamp + 1 days);

        // The authorisation itself is valid, but it is scoped to another token.
        assertTrue(authorizationModule.isAuthorisationValid(id));
        _expectHolderTransferReverts(alice, bob, 100);
    }

    function test_R1_unverifiedRecipientStillRejectedByIdentityRegistry() public {
        address dave = makeAddr("dave");
        bytes32 id = _issueAuthorisation(alice, dave, 100);

        // A valid authorisation cannot override T-REX's identity check.
        _expectHolderTransferReverts(alice, dave, 100);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        _createInvestor(dave);
        vm.prank(alice);
        assertTrue(token.transfer(dave, 100));
    }

    function test_R1_transferFromRequiresAndConsumesAuthorisation() public {
        bytes32 id = _issueAuthorisation(alice, carol, 50);

        vm.prank(alice);
        token.approve(bob, 50);

        vm.prank(bob);
        assertTrue(token.transferFrom(alice, carol, 50));

        assertEq(token.balanceOf(carol), 50);
        assertEq(token.allowance(alice, bob), 0);
        assertFalse(authorizationModule.isAuthorisationValid(id));

        vm.prank(alice);
        token.approve(bob, 50);
        vm.prank(bob);
        vm.expectRevert(bytes("Transfer not possible"));
        token.transferFrom(alice, carol, 50);
    }

    // -------------------------------------------------------------------------
    // R2 — single use
    // -------------------------------------------------------------------------

    function test_R2_authorisationIsSingleUse() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
        assertTrue(authorizationModule.isAuthorisationValid(id) == false);

        _expectHolderTransferReverts(alice, bob, 100);
        assertEq(
            authorizationModule.activeAuthorisationId(address(token), alice, bob, 100), bytes32(0)
        );
    }

    function test_R2_reusingAuthorisationIdReverts() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);
        vm.prank(alice);
        token.transfer(bob, 100);

        vm.prank(backend);
        vm.expectRevert(bytes("id exists"));
        authorizationModule.issue(id, address(token), alice, bob, 100, block.timestamp + 1 days);
    }

    function test_R2_unboundCallerCannotConsumeAuthorisation() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        vm.expectRevert(bytes("compliance not bound"));
        authorizationModule.moduleTransferAction(alice, bob, 100);
        assertTrue(authorizationModule.isAuthorisationValid(id));
    }

    function test_R2_complianceCheckIsViewAndDoesNotConsume() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        // canTransfer is a view call (STATICCALL); it must not mutate the module.
        assertTrue(compliance.canTransfer(alice, bob, 100));
        assertTrue(authorizationModule.isAuthorisationValid(id));

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
        assertFalse(authorizationModule.isAuthorisationValid(id));
    }

    function test_R2_rogueComplianceCannotConsumeAuthorisation() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);
        RogueCompliance rogue = new RogueCompliance(authorizationModule, address(token));

        vm.expectRevert(bytes("not token compliance"));
        rogue.attack(alice, bob, 100);

        assertTrue(authorizationModule.isAuthorisationValid(id));
        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    // -------------------------------------------------------------------------
    // R3 — expiry
    // -------------------------------------------------------------------------

    function test_R3_expiredAuthorisationRejected() public {
        uint256 expiry = block.timestamp + 1 hours;
        bytes32 id = _issueAuthorisation(alice, bob, 100, expiry);

        vm.warp(expiry);
        _expectHolderTransferReverts(alice, bob, 100);
        assertFalse(authorizationModule.isAuthorisationValid(id));
    }

    function test_R3_authorisationWorksJustBeforeExpiry() public {
        uint256 expiry = block.timestamp + 1 hours;
        _issueAuthorisation(alice, bob, 100, expiry);

        vm.warp(expiry - 1);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R3_issueRejectsPastExpiry() public {
        vm.prank(backend);
        vm.expectRevert(bytes("expiry in past"));
        authorizationModule.issue(
            keccak256("past-expiry"), address(token), alice, bob, 100, block.timestamp
        );
    }

    // -------------------------------------------------------------------------
    // R4 — revoke one / all
    // -------------------------------------------------------------------------

    function test_R4_revokeSingleAuthorisation() public {
        bytes32 id1 = _issueAuthorisation(alice, bob, 100);
        bytes32 id2 = _issueAuthorisation(alice, carol, 100);

        vm.prank(backend);
        authorizationModule.revoke(id1);

        _expectHolderTransferReverts(alice, bob, 100);
        vm.prank(alice);
        assertTrue(token.transfer(carol, 100));

        assertFalse(authorizationModule.isAuthorisationValid(id1));
        assertFalse(authorizationModule.isAuthorisationValid(id2));
        assertEq(
            authorizationModule.activeAuthorisationId(address(token), alice, bob, 100), bytes32(0)
        );
    }

    function test_R4_revokeAllInvalidatesEverything() public {
        bytes32 id1 = _issueAuthorisation(alice, bob, 100);
        bytes32 id2 = _issueAuthorisation(alice, carol, 200);

        vm.prank(backend);
        authorizationModule.revokeAll(address(token));

        assertEq(authorizationModule.tokenEpoch(address(token)), 1);
        assertFalse(authorizationModule.isAuthorisationValid(id1));
        assertFalse(authorizationModule.isAuthorisationValid(id2));

        _expectHolderTransferReverts(alice, bob, 100);
        _expectHolderTransferReverts(alice, carol, 200);

        // A freshly issued authorisation carries the new epoch and works.
        bytes32 id3 = _issueAuthorisation(alice, bob, 300);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 300));
        assertFalse(authorizationModule.isAuthorisationValid(id3));
    }

    function test_R4_revokeAllIsScopedToToken() public {
        bytes32 realId = _issueAuthorisation(alice, bob, 100);

        address foreignToken = makeAddr("foreign-token-2");
        bytes32 foreignId = keccak256("foreign-revoke-all");
        vm.prank(backend);
        authorizationModule.issue(
            foreignId, foreignToken, alice, bob, 100, block.timestamp + 1 days
        );

        vm.prank(backend);
        authorizationModule.revokeAll(foreignToken);

        assertTrue(authorizationModule.isAuthorisationValid(realId));
        assertFalse(authorizationModule.isAuthorisationValid(foreignId));

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R4_duplicateLiveTupleRejected() public {
        bytes32 id1 = _issueAuthorisation(alice, bob, 100);

        vm.prank(backend);
        vm.expectRevert(bytes("active authorisation exists"));
        authorizationModule.issue(
            keccak256("duplicate-tuple"), address(token), alice, bob, 100, block.timestamp + 1 days
        );

        vm.prank(backend);
        authorizationModule.revoke(id1);

        // Once the previous authorisation is dead, the tuple can be reused.
        bytes32 id2 = keccak256("replacement-tuple");
        vm.prank(backend);
        authorizationModule.issue(id2, address(token), alice, bob, 100, block.timestamp + 1 days);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R4_revokeUsedAuthorisationReverts() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);
        vm.prank(alice);
        token.transfer(bob, 100);

        vm.prank(backend);
        vm.expectRevert(bytes("already used"));
        authorizationModule.revoke(id);
    }

    // -------------------------------------------------------------------------
    // R5 — agent operations do not need or consume authorisations
    // -------------------------------------------------------------------------

    function test_R5_forcedTransferNeedsNoAuthorisationAndKeepsAuthState() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        controller.forceTransfer(alice, bob, 250);

        assertEq(token.balanceOf(alice), SEED_BALANCE - 250);
        assertEq(token.balanceOf(bob), SEED_BALANCE + 250);
        assertTrue(authorizationModule.isAuthorisationValid(id));
        assertFalse(authorizationModule.agentOperationActive());

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
        assertFalse(authorizationModule.isAuthorisationValid(id));
    }

    function test_R5_forcedTransferWithMatchingAuthDoesNotConsumeIt() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        // The forced transfer tuple exactly matches the outstanding authorisation.
        // The agent-op flag must prevent moduleTransferAction from consuming it.
        controller.forceTransfer(alice, bob, 100);

        assertTrue(authorizationModule.isAuthorisationValid(id));
        assertEq(authorizationModule.activeAuthorisationId(address(token), alice, bob, 100), id);

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
        assertFalse(authorizationModule.isAuthorisationValid(id));
    }

    function test_R5_burnNeedsNoAuthorisationAndKeepsAuthState() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);
        uint256 supply = token.totalSupply();

        controller.burn(alice, 300);

        assertEq(token.balanceOf(alice), SEED_BALANCE - 300);
        assertEq(token.totalSupply(), supply - 300);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R5_mintNeedsNoAuthorisationAndKeepsAuthState() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);
        uint256 supply = token.totalSupply();

        issuanceMinter.mint(keccak256("r5-mint"), carol, 250);

        assertEq(token.balanceOf(carol), 250);
        assertEq(token.totalSupply(), supply + 250);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
        assertFalse(authorizationModule.isAuthorisationValid(id));
    }

    function test_R5_frozenWalletCannotTransferUntilUnfrozen() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);
        controller.setAddressFrozen(alice, true);

        vm.prank(alice);
        vm.expectRevert(bytes("wallet is frozen"));
        token.transfer(bob, 100);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        controller.setAddressFrozen(alice, false);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R5_partialFreezeLimitsTransfer() public {
        bytes32 id = _issueAuthorisation(alice, bob, 700);
        controller.freezePartial(alice, 400);

        vm.prank(alice);
        vm.expectRevert(bytes("Insufficient Balance"));
        token.transfer(bob, 700);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        controller.unfreezePartial(alice, 100);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 700));

        assertEq(token.balanceOf(alice), 300);
        assertEq(token.getFrozenTokens(alice), 300);
    }

    function test_R5_burnAutoUnfreezes() public {
        controller.freezePartial(alice, SEED_BALANCE);

        controller.burn(alice, 400);

        assertEq(token.balanceOf(alice), SEED_BALANCE - 400);
        assertEq(token.getFrozenTokens(alice), SEED_BALANCE - 400);

        controller.burn(alice, SEED_BALANCE - 400);
        assertEq(token.balanceOf(alice), 0);
        assertEq(token.getFrozenTokens(alice), 0);
    }

    function test_R5_recoveryMovesIdentityAndFreezeWithoutAuthorisation() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);
        controller.freezePartial(alice, 100);

        address newWallet = makeAddr("alice-new-wallet");
        vm.prank(alice);
        aliceIdentity.addKey(keccak256(abi.encode(newWallet)), 1, 1);

        controller.recover(alice, newWallet, address(aliceIdentity));

        assertEq(token.balanceOf(alice), 0);
        assertEq(token.balanceOf(newWallet), SEED_BALANCE);
        assertEq(token.getFrozenTokens(newWallet), 100);
        assertEq(address(identityRegistry.identity(newWallet)), address(aliceIdentity));
        assertTrue(identityRegistry.isVerified(newWallet));
        assertFalse(identityRegistry.isVerified(alice));
        assertTrue(authorizationModule.isAuthorisationValid(id));

        // The recovered wallet is a normal holder: it still needs an authorisation.
        _expectHolderTransferReverts(newWallet, bob, 50);
        _issueAuthorisation(newWallet, bob, 50);
        vm.prank(newWallet);
        assertTrue(token.transfer(bob, 50));
    }

    function test_R5_recoveryToUncontrolledWalletRevertsCleanly() public {
        address stranger = makeAddr("stranger");
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        vm.expectRevert(bytes("Recovery not possible"));
        controller.recover(alice, stranger, address(aliceIdentity));

        assertFalse(authorizationModule.agentOperationActive());
        assertTrue(identityRegistry.isVerified(alice));
        assertFalse(identityRegistry.isVerified(stranger));
        assertEq(token.balanceOf(alice), SEED_BALANCE);
        assertTrue(authorizationModule.isAuthorisationValid(id));
    }

    function test_R5_pauseBlocksHolderTransfersWithoutTouchingAuth() public {
        bytes32 id = _issueAuthorisation(alice, bob, 100);

        controller.pause();
        vm.prank(alice);
        vm.expectRevert(bytes("Pausable: paused"));
        token.transfer(bob, 100);
        assertTrue(authorizationModule.isAuthorisationValid(id));

        controller.unpause();
        vm.prank(alice);
        assertTrue(token.transfer(bob, 100));
    }

    function test_R5_unverifiedRecipientRejectedByAgentOps() public {
        address dave = makeAddr("dave");
        bytes32 id = _issueAuthorisation(alice, bob, 10);

        vm.expectRevert(bytes("Transfer not possible"));
        controller.forceTransfer(alice, dave, 10);
        assertFalse(authorizationModule.agentOperationActive());
        assertTrue(authorizationModule.isAuthorisationValid(id));

        vm.expectRevert(bytes("Identity is not verified."));
        issuanceMinter.mint(keccak256("unverified-mint"), dave, 10);
        assertFalse(authorizationModule.agentOperationActive());
        assertTrue(authorizationModule.isAuthorisationValid(id));
    }

    function test_R5_controllerAndMinterHoldAgentRole() public view {
        assertTrue(token.isAgent(address(controller)));
        assertTrue(token.isAgent(address(issuanceMinter)));
        assertFalse(token.isAgent(address(this)));
        assertFalse(token.isAgent(backend));
        assertFalse(token.isAgent(alice));
    }

    // -------------------------------------------------------------------------
    // R6 — exactly-once issuance by issuanceId
    // -------------------------------------------------------------------------

    function test_R6_mintMintsExactlyOnce() public {
        bytes32 issuanceId = keccak256("issuance-1");
        uint256 supply = token.totalSupply();

        assertTrue(issuanceMinter.mint(issuanceId, carol, 500));

        assertEq(token.balanceOf(carol), 500);
        assertEq(token.totalSupply(), supply + 500);
        assertTrue(issuanceMinter.minted(issuanceId));
    }

    function test_R6_sameIdSamePayloadRevertsWithoutMintingAgain() public {
        bytes32 issuanceId = keccak256("issuance-2");
        issuanceMinter.mint(issuanceId, carol, 500);
        uint256 supply = token.totalSupply();

        vm.expectRevert(
            abi.encodeWithSelector(IssuanceMinter.IssuanceAlreadyMinted.selector, issuanceId)
        );
        issuanceMinter.mint(issuanceId, carol, 500);

        assertEq(token.balanceOf(carol), 500);
        assertEq(token.totalSupply(), supply);
    }

    function test_R6_differentIssuanceIdsCanBothMint() public {
        bytes32 firstId = keccak256("issuance-distinct-1");
        bytes32 secondId = keccak256("issuance-distinct-2");
        uint256 supply = token.totalSupply();

        assertTrue(issuanceMinter.mint(firstId, carol, 100));
        assertTrue(issuanceMinter.mint(secondId, carol, 200));

        assertTrue(issuanceMinter.minted(firstId));
        assertTrue(issuanceMinter.minted(secondId));
        assertEq(token.balanceOf(carol), 300);
        assertEq(token.totalSupply(), supply + 300);
    }

    function test_R6_sameIdDifferentPayloadReverts() public {
        bytes32 issuanceId = keccak256("issuance-3");
        issuanceMinter.mint(issuanceId, carol, 500);

        vm.expectRevert(
            abi.encodeWithSelector(IssuanceMinter.IssuanceIdConflict.selector, issuanceId)
        );
        issuanceMinter.mint(issuanceId, carol, 501);

        vm.expectRevert(
            abi.encodeWithSelector(IssuanceMinter.IssuanceIdConflict.selector, issuanceId)
        );
        issuanceMinter.mint(issuanceId, alice, 500);

        assertEq(token.balanceOf(carol), 500);
        assertEq(token.balanceOf(alice), SEED_BALANCE);
    }

    function test_R6_failedMintAllowsRetryWithSameId() public {
        address dave = makeAddr("dave");
        bytes32 issuanceId = keccak256("issuance-retry");

        vm.expectRevert(bytes("Identity is not verified."));
        issuanceMinter.mint(issuanceId, dave, 100);
        assertFalse(issuanceMinter.minted(issuanceId));

        _createInvestor(dave);

        assertTrue(issuanceMinter.mint(issuanceId, dave, 100));
        assertTrue(issuanceMinter.minted(issuanceId));
        assertEq(token.balanceOf(dave), 100);
    }

    function test_R6_tokenMintCannotBypassMinter() public {
        vm.prank(backend);
        vm.expectRevert(bytes("AgentRole: caller does not have the Agent role"));
        token.mint(alice, 1);

        vm.prank(alice);
        vm.expectRevert(bytes("AgentRole: caller does not have the Agent role"));
        token.mint(alice, 1);

        vm.prank(alice);
        vm.expectRevert(bytes("Ownable: caller is not the owner"));
        issuanceMinter.mint(keccak256("not-owner"), alice, 1);
    }

    // -------------------------------------------------------------------------
    // Gas
    // -------------------------------------------------------------------------

    function test_gas_authorisedTransfer() public {
        _issueAuthorisation(alice, bob, 100);

        vm.prank(alice);
        uint256 gasBefore = gasleft();
        token.transfer(bob, 100);
        uint256 gasUsed = gasBefore - gasleft();

        emit log_named_uint("authorised transfer gas", gasUsed);
        assertLt(gasUsed, 250_000);
    }

    function test_gas_authorisedTransferFrom() public {
        _issueAuthorisation(alice, carol, 50);
        vm.prank(alice);
        token.approve(bob, 50);

        vm.prank(bob);
        uint256 gasBefore = gasleft();
        token.transferFrom(alice, carol, 50);
        uint256 gasUsed = gasBefore - gasleft();

        emit log_named_uint("authorised transferFrom gas", gasUsed);
        assertLt(gasUsed, 250_000);
    }
}
