// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "forge-std/Test.sol";

import "@erc3643org/erc-3643/contracts/token/Token.sol";
import "@erc3643org/erc-3643/contracts/compliance/modular/ModularCompliance.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/ClaimTopicsRegistry.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/TrustedIssuersRegistry.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/IdentityRegistryStorage.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/IdentityRegistry.sol";

import "@onchain-id/solidity/contracts/Identity.sol";
import "@onchain-id/solidity/contracts/ClaimIssuer.sol";
import "@onchain-id/solidity/contracts/interface/IClaimIssuer.sol";
import "@onchain-id/solidity/contracts/interface/IIdentity.sol";

import "../contracts/TransferAuthorizationModule.sol";
import "../contracts/IssuanceController.sol";
import "../contracts/IssuanceMinter.sol";

/**
 * @notice Full T-REX 4.1.3 deployment used by the integration tests.
 *         IdentityRegistry (+ storage, trusted issuers, claim topics), ModularCompliance,
 *         stock Token, ONCHAINID identities / claim issuer — no mocks in this path.
 */
contract BaseTest is Test {
    uint256 internal constant CLAIM_TOPIC = 1;
    uint16 internal constant COUNTRY = 840;
    uint256 internal constant SEED_BALANCE = 1_000;

    uint256 internal constant CLAIM_SIGNER_PK =
        uint256(keccak256("part-a claim signer private key"));

    address internal backend = makeAddr("backend");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal claimSigner;

    ClaimTopicsRegistry internal claimTopicsRegistry;
    TrustedIssuersRegistry internal trustedIssuersRegistry;
    IdentityRegistryStorage internal identityStorage;
    IdentityRegistry internal identityRegistry;
    ModularCompliance internal compliance;
    Token internal token;

    TransferAuthorizationModule internal authorizationModule;
    IssuanceController internal controller;
    IssuanceMinter internal issuanceMinter;
    ClaimIssuer internal claimIssuer;

    Identity internal aliceIdentity;
    Identity internal bobIdentity;
    Identity internal carolIdentity;

    uint256 internal authorisationNonce;

    function setUp() public virtual {
        claimSigner = vm.addr(CLAIM_SIGNER_PK);

        // --- T-REX identity registries -------------------------------------
        claimTopicsRegistry = new ClaimTopicsRegistry();
        claimTopicsRegistry.init();
        trustedIssuersRegistry = new TrustedIssuersRegistry();
        trustedIssuersRegistry.init();
        identityStorage = new IdentityRegistryStorage();
        identityStorage.init();
        identityRegistry = new IdentityRegistry();
        identityRegistry.init(
            address(trustedIssuersRegistry), address(claimTopicsRegistry), address(identityStorage)
        );
        identityStorage.bindIdentityRegistry(address(identityRegistry));

        // --- ONCHAINID trusted claim issuer --------------------------------
        claimIssuer = new ClaimIssuer(address(this));
        claimIssuer.addKey(keccak256(abi.encode(claimSigner)), 3, 1);

        claimTopicsRegistry.addClaimTopic(CLAIM_TOPIC);
        uint256[] memory topics = new uint256[](1);
        topics[0] = CLAIM_TOPIC;
        trustedIssuersRegistry.addTrustedIssuer(IClaimIssuer(address(claimIssuer)), topics);

        // --- Compliance + authorization module -----------------------------
        compliance = new ModularCompliance();
        compliance.init();
        authorizationModule = new TransferAuthorizationModule(backend);
        compliance.addModule(address(authorizationModule));

        // --- Stock T-REX token ---------------------------------------------
        token = new Token();
        token.init(
            address(identityRegistry),
            address(compliance),
            "Part A RWA Share",
            "PARTA",
            0,
            address(0)
        );

        // --- Wire separate controller and issuance minter token agents ------
        controller = new IssuanceController(token, authorizationModule);
        issuanceMinter = new IssuanceMinter(token);
        vm.prank(backend);
        authorizationModule.setController(address(controller));
        token.addAgent(address(controller));
        token.addAgent(address(issuanceMinter));

        // The token is itself an agent of the registry because recoveryAddress
        // re-registers / deletes identities from inside the token.
        identityRegistry.addAgent(address(token));
        identityRegistry.addAgent(address(this));

        // --- Investors: real identities, real signed claims -----------------
        aliceIdentity = _createInvestor(alice);
        bobIdentity = _createInvestor(bob);
        carolIdentity = _createInvestor(carol);

        // Token starts paused in T-REX 4.1.3.
        controller.unpause();

        issuanceMinter.mint(keccak256("seed-alice"), alice, SEED_BALANCE);
        issuanceMinter.mint(keccak256("seed-bob"), bob, SEED_BALANCE);
    }

    function _createInvestor(address wallet) internal returns (Identity identity) {
        identity = new Identity(wallet, false);
        _addKycClaim(wallet, identity);
        identityRegistry.registerIdentity(wallet, IIdentity(address(identity)), COUNTRY);
    }

    function _addKycClaim(address wallet, Identity identity) internal {
        bytes memory data = abi.encode(wallet, CLAIM_TOPIC);
        bytes32 dataHash = keccak256(abi.encode(address(identity), CLAIM_TOPIC, data));
        bytes32 prefixedHash =
            keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", dataHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(CLAIM_SIGNER_PK, prefixedHash);
        bytes memory signature = abi.encodePacked(r, s, v);

        // The management key (purpose 1) also satisfies the purpose-3 check.
        vm.prank(wallet);
        identity.addClaim(CLAIM_TOPIC, 1, address(claimIssuer), signature, data, "");
    }

    function _issueAuthorisation(address from, address to, uint256 amount)
        internal
        returns (bytes32 id)
    {
        return _issueAuthorisation(from, to, amount, block.timestamp + 1 days);
    }

    function _issueAuthorisation(address from, address to, uint256 amount, uint256 expiry)
        internal
        returns (bytes32 id)
    {
        id = keccak256(abi.encode("authorisation", authorisationNonce++));
        vm.prank(backend);
        authorizationModule.issue(id, address(token), from, to, amount, expiry);
    }

    function _expectHolderTransferReverts(address from, address to, uint256 amount) internal {
        vm.prank(from);
        vm.expectRevert(bytes("Transfer not possible"));
        token.transfer(to, amount);
    }
}
