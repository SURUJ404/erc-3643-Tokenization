// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "./Base.t.sol";
import {Vm} from "forge-std/Vm.sol";

/**
 * @notice Stateful fuzz handler. Every action runs with a fixed, authorised actor and
 *         uses the real controller / module / token. The handler never wraps calls in
 *         try/catch: an action that cannot succeed is skipped before the call, so the
 *         call table should show meaningful successful state transitions.
 */
contract TokenHandler {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    Token public immutable token;
    IssuanceController public immutable controller;
    IssuanceMinter public immutable issuanceMinter;
    TransferAuthorizationModule public immutable module;
    address public immutable backend;
    address[] public actors;

    uint256 public mintCalls;
    uint256 public transferCalls;
    uint256 public burnCalls;
    uint256 public forceTransferCalls;
    uint256 public freezePartialCalls;
    uint256 public unfreezePartialCalls;
    uint256 public freezeAddressCalls;
    uint256 public revokeAllCalls;

    uint256 private _nonce;

    constructor(
        Token _token,
        IssuanceController _controller,
        IssuanceMinter _issuanceMinter,
        TransferAuthorizationModule _module,
        address _backend,
        address[] memory _actors
    ) {
        token = _token;
        controller = _controller;
        issuanceMinter = _issuanceMinter;
        module = _module;
        backend = _backend;
        actors = _actors;
    }

    function mint(uint256 actorSeed, uint256 amount) external {
        address to = _actor(actorSeed);
        amount = _bound(amount, 1, 1_000);
        issuanceMinter.mint(keccak256(abi.encode("mint", _nonce++)), to, amount);
        mintCalls++;
    }

    function transfer(uint256 fromSeed, uint256 toSeed, uint256 amount) external {
        address from = _actor(fromSeed);
        address to = _actor(toSeed);
        if (from == to || token.isFrozen(from) || token.isFrozen(to)) {
            return;
        }

        uint256 balance = token.balanceOf(from);
        uint256 frozen = token.getFrozenTokens(from);
        if (balance <= frozen) {
            return;
        }

        amount = _bound(amount, 1, balance - frozen);
        bytes32 id = keccak256(abi.encode("transfer-auth", _nonce++));
        vm.prank(backend);
        module.issue(id, address(token), from, to, amount, block.timestamp + 1 hours);

        vm.prank(from);
        token.transfer(to, amount);
        transferCalls++;
    }

    function burn(uint256 actorSeed, uint256 amount) external {
        address from = _actor(actorSeed);
        uint256 balance = token.balanceOf(from);
        if (balance == 0) {
            return;
        }
        amount = _bound(amount, 1, balance);
        controller.burn(from, amount);
        burnCalls++;
    }

    function forceTransfer(uint256 fromSeed, uint256 toSeed, uint256 amount) external {
        address from = _actor(fromSeed);
        address to = _actor(toSeed);
        if (from == to) {
            return;
        }
        uint256 balance = token.balanceOf(from);
        if (balance == 0) {
            return;
        }
        amount = _bound(amount, 1, balance);
        controller.forceTransfer(from, to, amount);
        forceTransferCalls++;
    }

    function freezePartial(uint256 actorSeed, uint256 amount) external {
        address actor = _actor(actorSeed);
        uint256 balance = token.balanceOf(actor);
        uint256 frozen = token.getFrozenTokens(actor);
        if (balance <= frozen) {
            return;
        }
        amount = _bound(amount, 1, balance - frozen);
        controller.freezePartial(actor, amount);
        freezePartialCalls++;
    }

    function unfreezePartial(uint256 actorSeed, uint256 amount) external {
        address actor = _actor(actorSeed);
        uint256 frozen = token.getFrozenTokens(actor);
        if (frozen == 0) {
            return;
        }
        amount = _bound(amount, 1, frozen);
        controller.unfreezePartial(actor, amount);
        unfreezePartialCalls++;
    }

    function freezeAddress(uint256 actorSeed, bool freeze) external {
        address actor = _actor(actorSeed);
        if (token.isFrozen(actor) == freeze) {
            return;
        }
        controller.setAddressFrozen(actor, freeze);
        freezeAddressCalls++;
    }

    function revokeAllAuthorisations(uint256) external {
        vm.prank(backend);
        module.revokeAll(address(token));
        revokeAllCalls++;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _bound(uint256 x, uint256 min, uint256 max) internal pure returns (uint256) {
        require(min <= max, "invalid bounds");
        if (x >= min && x <= max) {
            return x;
        }
        return min + (x % (max - min + 1));
    }
}

contract PartAInvariantTest is BaseTest {
    TokenHandler internal handler;
    address[] internal actors;

    function setUp() public override {
        super.setUp();

        actors = new address[](3);
        actors[0] = alice;
        actors[1] = bob;
        actors[2] = carol;

        handler = new TokenHandler(
            token, controller, issuanceMinter, authorizationModule, backend, actors
        );
        controller.transferOwnership(address(handler));
        issuanceMinter.transferOwnership(address(handler));

        targetContract(address(handler));
    }

    /// @notice Every token in existence is held by one of the tracked actors. This is
    ///         the core supply-conservation property for mint / burn / transfer /
    ///         forcedTransfer over arbitrarily long random sequences.
    function invariant_supplyFullyBackedByActorBalances() public view {
        uint256 sum;
        for (uint256 i = 0; i < actors.length; i++) {
            sum += token.balanceOf(actors[i]);
        }
        assertEq(token.totalSupply(), sum);
    }

    /// @notice T-REX requires the partially-frozen amount never to exceed the balance.
    ///         Burns and forced transfers auto-unfreeze, so this must hold after every
    ///         random action sequence.
    function invariant_frozenTokensNeverExceedBalance() public view {
        for (uint256 i = 0; i < actors.length; i++) {
            assertLe(token.getFrozenTokens(actors[i]), token.balanceOf(actors[i]));
        }
    }

    /// @notice Anti-vacuity: after the deterministic seed sequence, every handler path
    ///         has produced at least one real, successful state transition.
    function test_handlerActionsAreReachable() public {
        handler.mint(0, 100);
        handler.transfer(0, 1, 100);
        handler.burn(1, 50);
        handler.forceTransfer(0, 1, 10);
        handler.freezePartial(0, 20);
        handler.unfreezePartial(0, 5);
        handler.freezeAddress(0, true);
        handler.freezeAddress(0, false);
        handler.revokeAllAuthorisations(0);

        assertGt(handler.mintCalls(), 0);
        assertGt(handler.transferCalls(), 0);
        assertGt(handler.burnCalls(), 0);
        assertGt(handler.forceTransferCalls(), 0);
        assertGt(handler.freezePartialCalls(), 0);
        assertGt(handler.unfreezePartialCalls(), 0);
        assertGt(handler.freezeAddressCalls(), 0);
        assertGt(handler.revokeAllCalls(), 0);
    }
}
