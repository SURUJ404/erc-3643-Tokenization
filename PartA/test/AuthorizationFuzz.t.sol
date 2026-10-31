// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "forge-std/Test.sol";
import "../contracts/TransferAuthorizationModule.sol";

contract AuthorizationFuzzTest is Test {
    address private constant BACKEND = address(0xBEEF);
    bytes32 private constant AUTHORIZATION_ID = keccak256("authorization-fuzz");

    TransferAuthorizationModule private module;

    function setUp() public {
        module = new TransferAuthorizationModule(BACKEND);
    }

    function testFuzz_authorizationIsIndexedOnlyByItsExactTuple(
        address token,
        address from,
        address to,
        uint96 rawAmount,
        uint32 rawExpiryDelta
    ) public {
        vm.assume(token != address(0));
        vm.assume(from != address(0));
        vm.assume(to != address(0));

        uint256 amount = bound(uint256(rawAmount), 1, 1e18);
        uint256 expiryDelta = bound(uint256(rawExpiryDelta), 1, 365 days);
        vm.warp(1_000_000);
        uint256 expiry = block.timestamp + expiryDelta;

        vm.prank(BACKEND);
        module.issue(AUTHORIZATION_ID, token, from, to, amount, expiry);

        assertTrue(module.isAuthorisationValid(AUTHORIZATION_ID));
        assertEq(module.activeAuthorisationId(token, from, to, amount), AUTHORIZATION_ID);
        assertEq(module.activeAuthorisationId(_different(token), from, to, amount), bytes32(0));
        assertEq(module.activeAuthorisationId(token, _different(from), to, amount), bytes32(0));
        assertEq(module.activeAuthorisationId(token, from, _different(to), amount), bytes32(0));
        assertEq(module.activeAuthorisationId(token, from, to, amount + 1), bytes32(0));
    }

    function _different(address value) private pure returns (address) {
        return value == address(1) ? address(2) : address(1);
    }
}
