// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "forge-std/Script.sol";
import "forge-std/console2.sol";

import "@erc3643org/erc-3643/contracts/token/Token.sol";
import "@erc3643org/erc-3643/contracts/compliance/modular/ModularCompliance.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/ClaimTopicsRegistry.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/TrustedIssuersRegistry.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/IdentityRegistryStorage.sol";
import "@erc3643org/erc-3643/contracts/registry/implementation/IdentityRegistry.sol";

import "@onchain-id/solidity/contracts/ClaimIssuer.sol";
import "@onchain-id/solidity/contracts/interface/IClaimIssuer.sol";

import "../contracts/TransferAuthorizationModule.sol";
import "../contracts/IssuanceController.sol";
import "../contracts/IssuanceMinter.sol";

/**
 * @notice Deploys the full T-REX 4.1.3 stack plus the authorisation module and
 *         issuance controller.
 *
 * Usage:
 *   Set PRIVATE_KEY, BACKEND_PRIVATE_KEY, GOVERNANCE_OWNER, BACKEND,
 *   CONTROLLER_OWNER, MINTER_OWNER, and CLAIM_SIGNER.
 *
 * The deployment key and claim signer must each differ from the governance, backend,
 * controller, and minter addresses. All role addresses must be distinct.
 * No investor is registered by this script; register identities and issue claims
 * through the registry before minting.
 */
contract Deploy is Script {
    struct Deployment {
        address deployer;
        address governanceOwner;
        address backend;
        address controllerOwner;
        address minterOwner;
        address claimSigner;
        ClaimTopicsRegistry claimTopicsRegistry;
        TrustedIssuersRegistry trustedIssuersRegistry;
        IdentityRegistryStorage identityStorage;
        IdentityRegistry identityRegistry;
        ClaimIssuer claimIssuer;
        ModularCompliance compliance;
        TransferAuthorizationModule authorizationModule;
        Token token;
        IssuanceController controller;
        IssuanceMinter issuanceMinter;
    }

    function run() external {
        uint256 privateKey = vm.envUint("PRIVATE_KEY");
        uint256 backendPrivateKey = vm.envUint("BACKEND_PRIVATE_KEY");
        Deployment memory deployment;
        deployment.deployer = vm.addr(privateKey);
        deployment.governanceOwner = vm.envAddress("GOVERNANCE_OWNER");
        deployment.backend = vm.envAddress("BACKEND");
        deployment.controllerOwner = vm.envAddress("CONTROLLER_OWNER");
        deployment.minterOwner = vm.envAddress("MINTER_OWNER");
        deployment.claimSigner = vm.envAddress("CLAIM_SIGNER");
        require(vm.addr(backendPrivateKey) == deployment.backend, "backend key mismatch");
        _validateRoleAddresses(deployment);

        vm.startBroadcast(privateKey);
        _deployRegistries(deployment);
        _deployClaimIssuer(deployment);
        _deployCompliance(deployment);
        _deployTokenAndAgents(deployment);
        vm.stopBroadcast();

        vm.startBroadcast(backendPrivateKey);
        deployment.authorizationModule.setController(address(deployment.controller));
        vm.stopBroadcast();

        vm.startBroadcast(privateKey);
        _transferOwnership(deployment);
        vm.stopBroadcast();
        _logDeployment(deployment);
    }

    function _validateRoleAddresses(Deployment memory deployment) internal pure {
        require(
            deployment.governanceOwner != address(0) && deployment.backend != address(0)
                && deployment.controllerOwner != address(0) && deployment.minterOwner != address(0)
                && deployment.claimSigner != address(0),
            "zero role address"
        );
        require(
            deployment.governanceOwner != deployment.deployer
                && deployment.backend != deployment.deployer
                && deployment.controllerOwner != deployment.deployer
                && deployment.minterOwner != deployment.deployer
                && deployment.governanceOwner != deployment.backend
                && deployment.governanceOwner != deployment.controllerOwner
                && deployment.governanceOwner != deployment.minterOwner
                && deployment.claimSigner != deployment.deployer
                && deployment.claimSigner != deployment.governanceOwner
                && deployment.claimSigner != deployment.backend
                && deployment.claimSigner != deployment.controllerOwner
                && deployment.claimSigner != deployment.minterOwner
                && deployment.backend != deployment.controllerOwner
                && deployment.backend != deployment.minterOwner
                && deployment.controllerOwner != deployment.minterOwner,
            "role addresses must be distinct"
        );
    }

    function _deployRegistries(Deployment memory deployment) internal {
        deployment.claimTopicsRegistry = new ClaimTopicsRegistry();
        deployment.claimTopicsRegistry.init();
        deployment.trustedIssuersRegistry = new TrustedIssuersRegistry();
        deployment.trustedIssuersRegistry.init();
        deployment.identityStorage = new IdentityRegistryStorage();
        deployment.identityStorage.init();
        deployment.identityRegistry = new IdentityRegistry();
        deployment.identityRegistry
            .init(
                address(deployment.trustedIssuersRegistry),
                address(deployment.claimTopicsRegistry),
                address(deployment.identityStorage)
            );
        deployment.identityStorage.bindIdentityRegistry(address(deployment.identityRegistry));
    }

    function _deployClaimIssuer(Deployment memory deployment) internal {
        deployment.claimIssuer = new ClaimIssuer(deployment.deployer);
        deployment.claimIssuer.addKey(keccak256(abi.encode(deployment.claimSigner)), 3, 1);
        deployment.claimIssuer.addKey(keccak256(abi.encode(deployment.governanceOwner)), 1, 1);
        deployment.claimIssuer.removeKey(keccak256(abi.encode(deployment.deployer)), 1);

        deployment.claimTopicsRegistry.addClaimTopic(1);
        uint256[] memory topics = new uint256[](1);
        topics[0] = 1;
        deployment.trustedIssuersRegistry
            .addTrustedIssuer(IClaimIssuer(address(deployment.claimIssuer)), topics);
    }

    function _deployCompliance(Deployment memory deployment) internal {
        deployment.compliance = new ModularCompliance();
        deployment.compliance.init();
        deployment.authorizationModule = new TransferAuthorizationModule(deployment.backend);
        deployment.compliance.addModule(address(deployment.authorizationModule));
    }

    function _deployTokenAndAgents(Deployment memory deployment) internal {
        deployment.token = new Token();
        deployment.token
            .init(
                address(deployment.identityRegistry),
                address(deployment.compliance),
                "Part A RWA Share",
                "PARTA",
                0,
                address(0)
            );

        deployment.controller =
            new IssuanceController(deployment.token, deployment.authorizationModule);
        deployment.issuanceMinter = new IssuanceMinter(deployment.token);
        deployment.token.addAgent(address(deployment.controller));
        deployment.token.addAgent(address(deployment.issuanceMinter));
        deployment.identityRegistry.addAgent(address(deployment.token));
        deployment.identityRegistry.addAgent(deployment.governanceOwner);
        deployment.controller.unpause();
    }

    function _transferOwnership(Deployment memory deployment) internal {
        deployment.controller.transferOwnership(deployment.controllerOwner);
        deployment.issuanceMinter.transferOwnership(deployment.minterOwner);
        deployment.claimTopicsRegistry.transferOwnership(deployment.governanceOwner);
        deployment.trustedIssuersRegistry.transferOwnership(deployment.governanceOwner);
        deployment.identityStorage.transferOwnership(deployment.governanceOwner);
        deployment.identityRegistry.transferOwnership(deployment.governanceOwner);
        deployment.compliance.transferOwnership(deployment.governanceOwner);
        deployment.token.transferOwnership(deployment.governanceOwner);
    }

    function _logDeployment(Deployment memory deployment) internal pure {
        console2.log("ClaimTopicsRegistry", address(deployment.claimTopicsRegistry));
        console2.log("TrustedIssuersRegistry", address(deployment.trustedIssuersRegistry));
        console2.log("IdentityRegistryStorage", address(deployment.identityStorage));
        console2.log("IdentityRegistry", address(deployment.identityRegistry));
        console2.log("ClaimIssuer", address(deployment.claimIssuer));
        console2.log("ModularCompliance", address(deployment.compliance));
        console2.log("TransferAuthorizationModule", address(deployment.authorizationModule));
        console2.log("Token", address(deployment.token));
        console2.log("IssuanceController", address(deployment.controller));
        console2.log("IssuanceMinter", address(deployment.issuanceMinter));
        console2.log("Deployment key", deployment.deployer);
        console2.log("T-REX governance owner", deployment.governanceOwner);
        console2.log("Authorization backend", deployment.backend);
        console2.log("Controller owner", deployment.controllerOwner);
        console2.log("Minter owner", deployment.minterOwner);
        console2.log("Claim signer", deployment.claimSigner);
    }
}
