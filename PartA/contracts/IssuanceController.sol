// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@erc3643org/erc-3643/contracts/token/Token.sol";
import "./TransferAuthorizationModule.sol";

/**
 * @title IssuanceController
 * @notice Token agent for burn, freeze, forced transfer, recovery, and pause operations.
 *         IssuanceMinter separately owns minting and issuance-id protection.
 */
contract IssuanceController is Ownable {
    /// @notice Token controlled by this contract.
    Token public immutable token;

    /// @notice Module notified around agent-only operations.
    TransferAuthorizationModule public immutable authorizationModule;

    constructor(Token _token, TransferAuthorizationModule _authorizationModule) {
        require(address(_token) != address(0), "zero token");
        require(address(_authorizationModule) != address(0), "zero module");
        token = _token;
        authorizationModule = _authorizationModule;
    }

    /// @notice Burns tokens from a holder. Agent operation: no authorisation required.
    function burn(address from, uint256 amount) external onlyOwner {
        token.burn(from, amount);
    }

    /// @notice Freezes the full wallet. Agent operation: no authorisation required.
    function setAddressFrozen(address wallet, bool freeze) external onlyOwner {
        token.setAddressFrozen(wallet, freeze);
    }

    /// @notice Partially freezes a wallet. Agent operation: no authorisation required.
    function freezePartial(address wallet, uint256 amount) external onlyOwner {
        token.freezePartialTokens(wallet, amount);
    }

    /// @notice Removes a partial freeze. Agent operation: no authorisation required.
    function unfreezePartial(address wallet, uint256 amount) external onlyOwner {
        token.unfreezePartialTokens(wallet, amount);
    }

    /// @notice Forced transfer. Agent operation: no authorisation required or consumed.
    function forceTransfer(address from, address to, uint256 amount) external onlyOwner {
        authorizationModule.beginAgentOp();
        require(token.forcedTransfer(from, to, amount), "forced transfer failed");
        authorizationModule.endAgentOp();
    }

    /// @notice Wallet recovery. Agent operation: no authorisation required or consumed.
    function recover(address lostWallet, address newWallet, address investorOnchainID)
        external
        onlyOwner
    {
        authorizationModule.beginAgentOp();
        require(token.recoveryAddress(lostWallet, newWallet, investorOnchainID), "recovery failed");
        authorizationModule.endAgentOp();
    }

    /// @notice Pauses holder transfers. Agent operation: no authorisation required.
    function pause() external onlyOwner {
        token.pause();
    }

    /// @notice Unpauses holder transfers. Agent operation: no authorisation required.
    function unpause() external onlyOwner {
        token.unpause();
    }
}
