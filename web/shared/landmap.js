/*
 * Strekoza VPN - where on Earth there is land. Plain script (no modules), ES2017 max.
 *
 * Strekoza.LandMap.isLand(lat, lon) -> boolean     degrees, any longitude
 *
 * Origin: Natural Earth, 1:50m land polygons (public domain, naturalearthdata.com),
 * taken from the npm package world-atlas 2.0.2 (ISC) and sampled once at the
 * centres of a 0.25 degree grid. Antarctica and lakes are left out.
 *
 * DATA holds the grid from 84 N to 56 S, one row per 0.25 degree, rows divided
 * by '.'. A row is the lengths of its runs from 180 W eastwards, sea and land in
 * turn, sea first; whatever is missing at the end is sea. In the alphabet below a
 * length under 40 is one character, a longer one is two: 40 + (n - 40) / 64, then
 * the remainder. It is unpacked into a bit per cell at the first question.
 */
(function (global) {
  'use strict';

  var STEP = 0.25;
  var TOP = 84;
  var COLUMNS = 360 / STEP;
  var ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  var DATA =
    '..wNoH.v1NBKDdUD.toKDMCbFCoiEDoq.tgCCTDoJoYGDo2.tSEIotoBJIICov.tQMCECokPSDEGOHoW.s-pELGCVCeEooFJHC.s5DFo2UNB' +
    'pqGCKTsDE.tCoICkEIQp1FjroHDC.szGHODHDRCoINGBp0DjrWCoNEo7GNH.sqRILDYMkLp_BjrXGMNCFKCDKoPFoKS.snFCPRLEFHoEKqfr' +
    'OJIIgLpTS.snBCZCEVoICBLqkpnDIDo3KNCQIpZX.sYDKBIaGNDoCUKBqJpwFBKCSTDoVBBBFCWFCCpjIIE.saDJmCRDdBMYqLFGpeGDjrZK' +
    'COBI.steCCEQEchqPpQIGECIIZqgBBBobZBB.sqECDEcDhoEqPpSLBGCLQLrrWKC.sCLleJldEBqTpSBCQBOBCsBTGHDC.sECCMcXBEGEKbZ' +
    'qcpSBElcCCCrnJFP.rqHYQGIMVEoKLqjpXCDKDFBMsaU.rjIBHSUHMKLBEEKBmKqmIBpSCDHKJFHsPU.sUHJIjDDkMqmIBpfRIKsIGWF.rcF' +
    'CLgEEFJCkDFKBTaqfDCphLCGMJBB.rjNQDkMJCKIDHBVfMDqPECpgOMLsVH.rVFMDZDoPFJKDMBKYENEDqRphOUCsVP.rJOpIkhqrpdJsTCT' +
    'M.rHQHDocNRoFdCCqbGEpgGqeJpZZ.rDLCHaFQCKCDCDCJMEFCDBdBPoAqPOBplCqcLpKBOXFOCC.q-PDEFHPIPFFDDLJVSGOGnqXLBslPpU' +
    'oN.q-GBENQMFPIDFCKTHoyGYp9EBsWZpFCBCJGBoMBCo7DoPB.rGDEEKNJHBDBFJDBBCQLBJKoADomp3sTapJXBoQo3KEG.rKFEGCQJOLIEJ' +
    'EBFBLKDBOTovp0sOWpFoxCBovDETEI.rSOCfFDMMDBDJFoMosp1CBBBsEBCQonDao8o2UCIGCBG.rXHDEGVFENKGMGoIowprJGr9UpBpBo4W' +
    'CFJQ.rjOoPKGoHBCoxpqBDsIRo_DBo8o_GCCHCVJ.rfNoVBUFDUCLo3pssEPBBpCo8.q3OrYpjBKpxBpoNpGDCo0HF.q2VCHo0FpmBDpgECs' +
    'HOo3CBCNo0LBozCRD.q3goYCCECBJUphpmsDOpKDBouEGoMBobE.q4ijIQPFULLHIDLowpUBBCOsCOo3VDoqLMGIaHoWK.q2jlINQHRKMEOC' +
    'PovpIBGBGCGsIBBBCGoMFlVBorJRCTTNBFoHBFJ.q1fEIXIBETIFBFQJMDUBPorpJBRsJMoPENBYYBolCoKDCNW.q1bCOCGGEGKLFENHPKLE' +
    'DBQCGEGotpMDBBKsDOoMKLBQDFo7Bo1oHB.q0YDPBMDGELLYEHRMDVJHorBDpQCJsDMoNPJCIBMqZoIO.qyYEbBBBKDKOVFGQOGQDBGNonBB' +
    'pOBCEFsELoNQJDFEBFHqSBFoAWCE.qxWGoBDLSPGFRODTBGBOoopXsFPoNQJCIMHqQCCoCYCBBM.q0TFoDDLTOFDSPDoFojIBpTsAQoMQFGD' +
    'GCNIqOPBcVFP.q4OLoNUFKIPREoABDDBocHCDDpPr_RoKQEJDcBqONDLBPoA.AIqyGYoHUEIBCKOSBoFBIoaBGpFCLBCsBBCLoGSFIIWCqRK' +
    'VDoKpLD.AJoqHpZCToOgOWGBDBoNoeCIo-HKoOBpeBpECCBBJoBXFQCQEqSIoppDF.oxHBEDGphoReOPobBGoiDBo1BCCFFKoLBpdFDBDEo8' +
    'OnYFhBCCqVDorFWGBogC.ooepkLGnLCRPNofBKoQJEo0BKGKqGFCBBFCDBFBHo-BBBBCoAWGjDsI.olDBoFoqCoXmXSPEDdCoAoVKBo5qeJB' +
    'WpHCgVGjDsK.ofoaoUBDBFFJBeoYSQVBDeEfBECDoLHCo8BPEBp9BCBCBDGBHBOCEpJGdVFkBsL.odoqoDGDBCHHCdoZUPnCDBOoBoKJFCBp' +
    'Gp_DCHBeBBIBpFEZXFswgHEKBFEC.ocoxGBSBFICQFEEKQoNBDRFIBBJDBXMIDFCEBBfCCoMLDBBpEp_DBFBoGCCpFOMBCUFs0GJLDCDEc.o' +
    'bo6OFBGCDBUCDCQPmCNBDOICCILBBTNPBECDkoLGHpCp-EBBBFBoNoUFoDRNSFs2BbKh.oZo_IMCoQTaHPJOINFDPPJCLbBDoeo9p8BEBDoV' +
    'BLoIIoCUKRICGsqBfIi.ACoNCCpNCIEoZBDHUIDHFJBEBBMBBDCBNDGNNJCKDEcoao-p6CBCGomoGFODREGZIPKGEsmBgFl.AGoJqoENIIBB' +
    'OBQHKMCIJSYBCCBWoVEEo4p_CBEBotWBjFJBFGDfGSEKDslBoj.AIoGqqVHBBBEdDMPCJINeBEboPHBokBNqFFCCCotWIVEBEGSBiBUELDtw' +
    '.AMoFqiiIZHBCFaFCCQUIIYCBoMEDolDEqHCHCBo1TJOo1GKBty.AQoEqfSDJTSBEEDdFCBRTJBFDZBFoGosqNBIo9QKKo4GKBty.AToEq1D' +
    'BBoGDeGURJKioBCBHBofqao_MFLo7HMFtt.AUoFq2CoGEfCXQHMioBopqYpDKFLo6HuA.AUFBoAq2DoHBoPklCBjooqYofCjMFJo5IuA.AVD' +
    'JlBCquCoGBoGBJkoFloiqXojChNGEo6IuC.AUDMmCCqsBo1CFloFBCfokqXooFZPo7BCCDGuF.AWBBBNUGLsCGFoAZBBDQBDfoWCMoHDXDDC' +
    'pGoqJSHFEpAIuH.ABEkNCBIIsHoGcHDBKkoVCHoJBCELBCCCJpIouNGJKBv3.ABEhOsHBCCBBNCBBCCCnXMLloUCGoKKECBTpGowXwG.ADDY' +
    'BENsSDIDEBBoEWBBJHoBFBoMDBCBoMKDZBBo_BBoALnVwI.ACOPVsQEDFEBCbEGBBdJHoDoLofDBdpAlPlVwJ.ABQOVsYDLYHBiLDoFFBoDo' +
    'hho-BBkPmDBEDKwI.SKaVBr_ENUoHoQoHoaoBo6oCPnHGKv1BFBI.XFbQFr-FRPOCkoNCDCBnogCBco-oBNoBIKCv_EB.ZDoHr9HSQHLgoNB' +
    'BoEoiBBbo9oEKoFBBIwH.okr0BGILCFjfoPBCoBoiYpAoELoKHwK.olrlBBBLMNFIggoMoEofFCSpBFBmKoPCwN.hBDClrrBCBCOCEHJEOBW' +
    'LCPoMoDoqJpDBDDBlKxI.hCDEcr3VEYDXOFJBBoNoBqbCCoCMxL.oBBUECr5VBdBZOGGoRmqeoBMxQ.oVr-fGoDBCNHBoTBBhqboFMxR.oVr' +
    '7hGgBNCDLoafqdBCoCMwTEoJBJ.oTr6kELCGHJCSKoafqYBBoFPwQEoJJC.oRr7oLEEOBHWFoZepjBBBoIoJPwPEoG.oSr4BBoLDGXcBoXdq' +
    'UCCCBoDQv-BDBLEoC.oPr6oPBIWBBZDoWcqVoJRv2NIDBCn.oQr4oZYbBoXaqWJBnRv1NHJj.oToREIBFBqpoZboyKBNqVBBBEBCoARvzPFK' +
    'i.oUBBCBoIEKHqpoYhBBotGBBBNqXoJQvzRDKi.oTMBoADMKqlobgo3Mp_BZoJQbCvTcj.dCYBEKBoAEMGCEqiocgGCMBolIp_CZECoGGBHB' +
    'COLvRcQBEKD.oLGFIBmFOCBMqeodfTComCBEqcoLFBGBDBBHUvLdOECNC.oNDIEEkFJHBZGBqLoeeSEopBqcBBoNQBXvObJFB.ohgKFoCqLo' +
    'chQGrtoObBJu8FQaK.oggIFoGPBp6ocgRGrtVBdZu2IDBECDLOUM.ogfoXMBp6oajPJrJBkREcVuzhBCICCWNFB.ohEDBBDBFBPoVFBqAoYk' +
    'BDLKrHBjCBMIZTDCuylCgMED.ogBDBGCCBDOoZECDBp_oToBHOrGCiOJUbBBuwofMFB.oyOFBoWECCCp-oUoADSq5BFHlLKWVEDCBuqogM.o' +
    'yMFEoXEDCBp9oWjBCBSBBq2CFGoBBBEOVfupofO.oxKHDoZGBCCBBp6oXoUq0BFGoXTJCUupocSCC.oxIGBBGoZEBDBp9oXoTqyCFHBHoJBG' +
    'SHCNDGunocZ.owGHIodCCCCp8oXoUqxBCCCPoHDGSHCLGGukoeX.ouIIBBCBBodBBCBBEp7DGoPoUq2BBOoDHHRHBMHEujofY.otHMBoiCCB' +
    'BDBqGoLoUq3OoCCCEJQTutofa.oqGo0CBEBCBqHoIoSq3DBLoFGKOBBRutofd.onHo2BCCDBBBBqIjBKoUq1CBLoELHNUusofbBC.omHo6BC' +
    'CBDBqIgDJoXq2KoFIJJZurogaCC.ohDDEOBoxDCBBBBqJcBKoZqyBFLoBIBBDBBCBGbupoiZ.ofHpFFBGBqJiocqyCCMoAGFHBFculokZ.oe' +
    'DBBpGBCDCDBqOeoeqyBDNoBICFDBfukolZ.obCBBpMBBDCBBDBqWRojBBqjEBEEOoAECDEBLCYuhIBofZRB.oWEEBpNCBBEDBqXNopqhLCGC' +
    'ImBBECBCCBBgulIDoeaRB.oVEpbBCqYKoxqcMIKnFNBOGFuoooYYB.qeqYMouqeLFBDMlHICBCKKCuuokT.oQBpbBLqXMorCCqWQFBHLkIDI' +
    'Gu-BCFFKCoLR.oMDpdDBBFHBqRNonBHqVBBNNMiBCSBvDCCCBBGKBoMQ.oMCpeEHEBqTNoiBBDHCDqSONLeDCvbDBBJHCoMQ.oGCBCpjCHBB' +
    'CBqTNojBQqROHBEOWv2CGoLQ.oFBpoDLBBqRBEIo1qSNHSSBCv3CGoLN.qXBMDBqQCDIo0qROFBCQCENv6CGoLKoRD.lBpyCJBBqUMo0qQCB' +
    'LJXLv7CGoMJ.XBqCBKBCCBqPMozqQNKXLv7CGoNI.VCCBqNBBqSLozqPKLZLv9BGoNH.HBDBBBqZBBqUHozqQJLaLv9CGoNHokB.qnBBqVHo' +
    'wqUESGBONv7EFoNF.qpqVDDBorGEqqPKCCv6FGoMEovB.qprsIEqmWFwBGFoNB.qurmIEqmMBIEwDHGoHB.qnEEFBrdJEqmFFBCBLwEGHoIB' +
    '.qoJDrdJEqlHUwEGHoHC.qqJCDBq8kEqkDawEHHoFB.qtHCq-KDYEBEq5wHHH.quGCBBq7OETHIBqpCGwJHIoCB.qwGFq4PGPMCEqoEDwKGJ' +
    'oBB.qxICq0HHJDPSqowPHEFB.q0FEqwFNXSqqwPHEGBlB.q1GDqtEQWUCBqaHBwTHD.q5BDqoBEDRXWqawbID.q1FBBDqqCNBDYWqcwZKB.q' +
    '2HCqpCPaWBCqbwWMB.q3qwCUWDEEDBDCBDqhwRLC.q3EBCBqnCUMBaCDFqhwOME.q3quBVnCEBBCqjp6EtmNE.q4qrBYDBNBZBCCqkp0HoHG' +
    'BDsuOFiB.q4rFCBMCrDpdCPIoJNssODBD.q4rFEGEDrEpZFOKoFPstOCEB.q4rJDCEDBDrCpXHCCGBBNoCQssQBgB.q4rJJCCCrEpVNGMoCS' +
    'sroIB.q4qhBiCMBDrGoQDoXOILoAUsroIB.q4qgBhCBFIrJoOFoZLLCDBBDnRECsnTBaB.q4q_FNrKoOFDBoVPMBoCQsuTEVB.q4q8GMrNoP' +
    'FBBBCoSQHInQsuVESB.q4q6GKrRoOLoPTDPjPBCssWFQB.q4q0BCJHrUoABNLoPmjNsvXGLC.q4q0LHrVmGLLoOoBhOssYIFBCB.q3qyOGrV' +
    'mJLKoMoDhOsqYPBB.q3qwSCq8EFBRjMNKoKoFfPsoZP.q3qvrQYCWGHPNLBBoEoIePsmbP.q2qvrOoKKCRNMoFoKcRsYCIZT.q2qvrOoJZBF' +
    'NOoCoMbSsVEFaP.q2qwrOoIYCGMRmoPZTsRlO.q2qurRoIVEILSkoPaSsRkCIF.q3qurQoIWDJMRkoPaREBsKnCKB.q3qvrPoIWDLQMjTKab' +
    'QCEsIoAE.q4qqBDrPoGYCNOOjQPWdPCEsHoBC.q4qqDBrPoEoDNNkMTUfVsGoED.q3qkraoAfCRNKoFCZNiWsEoCCCB.q3qnrXmgEROITFIH' +
    'opVriBhoCF.q3qhBBrbmeGSBBNFSDBFCBBIorMroGcoDG.q3qhrdlgFVHCEEOBEJBBCCoyKrnHaoFH.q3qhrdkhFWGFCFLDBBBHBCo0NrmHa' +
    'oGH.q4qfrdkLCVFYDHBGLJBEo1QrgILBNoJI.q5qerdjLEUFYEMNNo0RrfJGIKoKI.q5qWBGrdkMCVEaENMOoyPrhKCNIoKI.q5qVBDCBrdl' +
    'jCcFNKNBBoySrYCBNBNKoJI.q5qVBErfmFBoTCQHCCOowUrXNDOLoHI.q6qUCDrgloYCQBBJBDKowUrXfMoFI.q8qPBCBErihoZDUBDFBBHB' +
    'BoxUrYdOoEH.q8CBqOBBCCrigoPCFDBCRBCFDDBBJoxTraaQmBEG.q_qQCCrigoNLYHDBDBJovTrdZCBBBJmBCI.q-qQCCrjgoNLZHEBCBDB' +
    'DoxSrdFEVKnJ.q-qPDBrkcoUHbEBBQo0PrcELQKeCFK.q_qOBBrlGDUoDFOGZGSozPrqRLdBEM.rBqPruSXEFHBJBDNDaBBDUozLBBrnCBPC' +
    'BKdBCN.rBqPrvHdhoVBKGFKEBDoWCrqXMcR.rAqQrvEYnoeBEFHHHssXMbR.rBqNrzBXoBodBSDLsoBBYMaS.rCqPrxBVoCPBotspbLaT.rD' +
    'qOrvDRoIoYBisobMUDDPBC.rFqICBrwEPoJoKDBCjBIsmcLOcBC.rFqJrxOEoLoOHZGIslcLOaDC.rFqJrxocouFKsldGCBNaBB.rFqFr0od' +
    'o9smbDBBHBJJGECBDB.rKp_r1obo-splBGJGBBH.rLp-r0obo_sqoDFGECE.rOp4r2odCBo6ssoACECBICE.rQp0r2oho7ssnEBBDIEC.rOB' +
    'Dpxr0omo4suWDLHCBBDDB.rTpwryoqo2sukIDD.rTpurzotDCgDoLswkBBGDB.rTptrzo2aJoIswmF.rUpqr1o6ULoHsziBBF.rUppr2o6TQ' +
    'oDszjF.rVpnr2o8SUnswBDiF.rVIBpdr2o9SVls0jBBD.rWHEpar2o-RdMGKs1jBBB.rXGHpWr3pEMfHJBBCs7kB.rXGHpWr3pHIkBtK.rYF' +
    'HpWr3pJFtu.rYFIo3BCCDDTr3pKDtsoAB.rZFHoxCBRRr2rDCBBr2CB.rZFHojBSQDDKr2rAIr3BB.raGGoeBCGEBHZJr1qBCoWJr1.rcFBB' +
    'DoePFBCYJrzqDBIBoLMr1.rOBOFEodXCZHryqFBHBoNKrz.reFDBBoaoLIrwqGCoUKr0.rfEGoVBBoNJrSBPBKqICFBoPKry.rgFFoUoPIrY' +
    'CIBKqKCEBoPLrx.rfGGoQBBoQIrWBBBDBEBJqNCoUKrv.rfGJoNoSJrbBKqSCBEoOLrt.rdJIoNoTIrlqTIoOOrp.reJHoMoUJrkqUIoOOrn' +
    '.rfJHoLoUJrjqVIoPOMDrW.rhHIoLoVIJBrYqWIoQOIBCDrV.rkGIoIoVBBHEDraqXJoPSCBBGrThB.rlFJoHoXHLBrTqaIoQbrT.rnEIoIo' +
    'WHreqbJoPXCDrR.rnEHoJoXFrfqcJoNECSCDrS.roDIoIoYEreqdKoNCDRCHrO.roEJoGoZDreqeJoOBDQDOYDqr.roELoDolBHBrNqeKoNB' +
    'DPEUBVqpJC.roFLoColBrVqfJoRNHoBqoJD.rnBBELoCokDIBrKqgJoQOHoDqjBCIE.rqDNnsiqiJoPNJoCqjKFIC.rsCBBLmonCrQqkKoPD' +
    'DDMoBqjKF.rtELlooBrPqlLoloCqfKF.ruELksfqmMonoBqcLF.rvDMjsfqmNoonowBpAOF.rwCNioVFYBrDqnNopnovBo_OG.sAhoRPrWqo' +
    'NopoADBopBoyBKRE.sBgoPFEJWBq-qqLoqoDoqBBBowBDXD.sBgoOEFNCBTCq5qsKorlBBosCBCovCBZC.opCqugoOBKBBLrOquJorlNBodC' +
    'CEotfB.sCgoKBBBFBKKrLqwIoqnLCoWBBBEBBGos.r9BEfBBoRCMJrJqwIoqoALCoTRoaDL.ovCqqfhKhHrHqwIopoCKCoRUoXJD.ozCqmgc' +
    'OhKKCq4qxIonoEIDoQVoVKC.o0DqjhbPiKrEqwIomoHEFoRVoSMC.o2BqkgbOnKrBqvJokBBoQoQWoRMC.sBjaNoALrBquKohoToQYoPOC.o' +
    '5BqgjZMoANrAquMoeoUoPaoN.o4EqekYMnCQDFCqyquNodoUoObBCoJNH.o4EqfjXMoSNqvquOocoUoLhoINI.o4EqgjWMoUMqtqvPoboUoJ' +
    'joIMI.o4CqkiUOoTNqtquPoboUoIkoIMH.sIgTOoSBBQqqqvPoXoYoGkBBoHMHoFB.sJjJDDMBBoNCHQqpqvOoWoZoGnoGMG.sKjEWBBmFKS' +
    'ECFGqfqwOoUoaoFoAoHMDoDECB.sNoUnHJBIDPGBBqdqyMoUoaoDoDoHoRH.sRoOoCDCBSCq1qzMoPoeoCoEoIoQH.sSoNr5qzNoNogoAoFo' +
    'IoPI.sToMr4q1NoMogmoHJBnoPH.sWoJrUBjq1OoLogloIKBnoOI.sYoHr4q1LBCoFomkoJJCoAoMJ.sboErXCeq3LBCoBopkoIKCoBoLI.s' +
    'eOBZpEBqLq3OnorioKIGoAoKI.sgLFVpEBpyBZq3OmotfoMBCDHoDoGBBH.skFIUDCFGrpq3OmotcBBoQCJoDoGG.symrlq5CCJmouaoeoDo' +
    'GG.s0koyBqKq7LkowaoeoEoFG.s1mrGBaq8Lho0YofoFoEG.s2krEBcrAJdo3YofoFoEG.s3krgrCHZo8YofoEoFBCD.s4jrhrBHYo-XofoF' +
    'oGE.s5irirBGXo_XofoFoFFCD.s-crjrCGSpDXofoFoGDCCBBBCBC.tAarkrDEQpGVohoEoMBBDCB.tEFBQrjrEEKpMWoKBWGEhoFDCBCBCC' +
    '.tKQo3BqDrFDJpNWoKBWGEhoGDHC.tJRrjrGDGpPWoKBXFEioFDKB.tLPrkrHoBDorVoKBVBBFHeoHCCBFB.tMNoICqyrIoBDorUohBBFJco' +
    'HCEBCBDE.tNMoGEEBEBcBqNrHpXTojFLaoDBNCCE.tOLoGEECquDBrBeCo6RoLBYEMaoWD.tPKoEEq5BBq_eEo5RoLBYENZoLCKC.tQJoCFH' +
    'GqurDYGo7QoLBYDOYoMFEBBD.tRImKDKSBqWBDrDPPo7QokDOWoOEGC.tRJiCBKBNqurCMSo7PojERRoFBKDBCFB.tRJgdHBIIDCqSrCFYo7' +
    'PojDRBBPoGDIBBBBCBBDC.tRJgPBWHGFCqSreo8PojDVJBBoHCNCCBDCBB.tRCBHfODYCIEDqUrco9MomCWIoICOCBBCBBBCB.tSCBHdPEiB' +
    'BqZrao-MolDXGoIBPDCD.tTBBIcPEnqWrao_KFBogDWHoHCPECBFB.tYHKFKRDoBqVrZo-LEDofDWFoJBRCJC.tZGBBFKHSCoCqWrYo_IGDo' +
    'eHTDoJCTBBBHD.taIDEDFFoWqYrWpAHHEodHTCoJCbBBE.tZBBOFFCoWqYrWpCGHFocHTBoJBYBEG.tcMEBCFBocqSrWpDEHHobIozDCJ.tc' +
    'BEFJFBoeqRrUpFBJHodGoyEBK.tiFIolqQrTpQHobBCFowR.tkEHomqQrSpQIoeFouCBBBBCKgB.thBCDJomqQrQpRIoeEovBCBFJo8B.txo' +
    'lqTrNpRJoHBXEotBHHBCqKB.txolqUrLpSIoIBXFBBoWBbGCB.tyonqSrKpTHofBBHoTDSCHGCB.tyooqToOGqLpUGohBBHoRGZG.tyopqUo' +
    'GOqJpVDolIoQGbF.tzooBDBHqJoEQqHqmJoOIdB.tyo4qHnVqGqmKoNKbB.tyo7qFkYqEqTDSKoKP.tzo7qFQIIbqDqUKLLoJPCB.tzo8qGK' +
    'QCdqDqVKKMoFO.tzo-qGFoKLBp2qWKKMoDR.tyo_qIBoODJpzqYKJMoCShB.tyo_BBrJpzqaIKLSBWPBB.oqBsho_rMpvqcJILSCUR.tzpBr' +
    'HBDpuqfIIKnP.tzpBrGBEptqgKHJnS.typCrMprqiKGJmS.txpDrMpqqdBGKFJhY.twpFrKpqqfBGKGIea.tupHrKppqhBFKHIeaoBC.ttpI' +
    'BBrIpnqrMFGdboBB.oyBsTpIrJplquLBBEGUCGbnB.tspMq9BJpkqwMGEUFCdbBJC.ttpLrGpjqsBFNHBUmYCKCBCqJB.trpNrGpiqtCFOBB' +
    'BBCCSnIDLDKBBD.topPrHphqvCENBDDBTkBCGKBCCDLBBB.topOrHphq2QYjJSME.topPq7BLpfq4RWiKBMDOCCB.topMDCq5BKpfq6RDBSh' +
    'JBfB.s6BoEpMBBEBrDpeq8PEBShJBfBJE.s5BBBoCpMDJq_pdq3BGPViJBcCBBLBFC.s7BCBnpNCJq-pdrANDBThJBMBTBPF.s6DoBpNCJBG' +
    'q2pdrBOXfJDFBBGTBIBCLHB.tkpOBBCHBKq0pcq7BGQUBBcKEDGgBBMGC.tlpMBLBMqzpaq8BGQWbKNBBBBQBNNoVB.tlpQBEDPqypYq9CGP' +
    'ECLBEaLLWDPJFBHD.tlpRBBCUqwpYrFPDEPaLIBBKEBDODGJIBDG.tlDBpRBTqwpWrCBEQECPZMJoDGBBLJdD.tlDBplqxpUrJPBBCCQZLKo' +
    'JBIQ.tmBCplCFqqpSrHBESBDEBJZKMoEFBBGUkBBB.tnBBpkBLDEqhpQrNSBBEDIYKGDFYDBCJLFX.toplBUqgpPrIBESIBOFBMKGDFPEEKI' +
    'JEalBDB.tnp9qfpNrPRXCBBEBBIKHCFPFFBCBCDIoCiC.tlqAqfpLrSOjHNECFQEDBICIDBoAiB.tkqDqdpLrSPiDDBNEDFoBDDoBgB.tjqE' +
    'qepKrTNoPDFHoGoAgB.tjqGqdpIrVMoPEEGoIoBZEBB.tjqHqdpHrXLoOEECDCoMlZDBB.tjqIqdpFrZKoODIDoPkYC.tjqPqWpErbIoPDGB' +
    'BBBBoShWDKB.tkqPqWpDrVBGHoOFJCnBTfFBPFJB.o4BsDqPqWpDrdBBCBBoPBoTBNiFBBNNB.tjqQqWCBo_rfBpOCOjHKOC.tkqQqVpCCBr' +
    'hHpDCOmFBBFRC.tlqPqWpCrjLo-CQleC.tnqNqWpDrhMJBo0CRkeD.toqMqXpDriPDGGCFBo1hnB.tpqMqWpDrkYBECBoQBLCbhnC.tqqLqX' +
    'pBrlZojBdhoAB.tqqLqXpBrqVoOBCBPBaaBLkBHB.trqKqYpBrySoFDMBFCZZFKjBBBGB.tsqIqZpBr0QCBKBTBTBnFBCBOKJkBHB.tsqIqa' +
    'o_r9BDJCCEFEEHCBBBEHCoCCBCFKCBLIlBLB.ttqHqao_sEBCBDHCDDMKHoOLNHLBmB.p3BrNqGqapBsKCBFLCPGoRLMIoJB.tuqFqZpCstF' +
    'oUIQJOBdBBC.p3BrOqEqbpCsWDQFovJDBlCFB.tvqCqcpCsVFOFoxKDCjE.tvqBqdpCsYELFozJEBmB.tvqBqepCsYDMDoeBYIDB.twp_qfp' +
    'EuNDoEB.txp8qipDsjBpDBBBoDC.txp7qjpDshBolB.txp6qkpDtvC.typ4qlpDtBDCCmDoFB.tzp3qlpDLBszEGBkDodB.tzp3qlpDtBBHF' +
    'gE.t0p1qmpDtIKBCCBVG.t1pzqmpEiCsdVBDTG.t1pzqlpFhEsbZVG.t2pvBBqlpGSBPDsaZVH.t2pvqmpHhFsZZVH.t3ptqmpIhFsZXWI.d' +
    'CtYptqmpIfHsXZWI.gCtVptqmpIeJsKBLZCBTI.t3ptqlpJeJsHGIaCBTJ.t4psqlpKcKsFBBHHZXJCB.t4psqlpKdJsDMHXYN.t6pqqlpKa' +
    'MsEMBCDXYPotB.t7ppqkpKaOsCMBFBYXPotBFB.t7ppqkpKZBBNsBoGVPouCCB.t9pnqkpKXOBCsAoIUPovB.t_plqjpKWCBNBBsCoITP.uB' +
    'pjqjpJUTsDoMQQovBCB.uDphqjpITVsBBCoMORowBoGC.ppBrzpfqjpHUVr8BCoSFBHRpdDBB.uHpcqkpGUWr7DCoVITpcB.uIpbqkpDXVr7' +
    'EBoXHU.uKpZqkpBYWr7odFVpYB.pRCsQpYqko_aWr7ofCWoxBkE.uMpXqko9cWr7o3pVF.uNpVqlo9cWr7o3pWE.uOpTqno7dVr7o4.uPpSq' +
    'oo5fUr6o6.uPpSqpo2hUr5o7ozB.uPpSqpo1iTr6o8pWB.uPpSqqozkSr5o_.uPpSqqoylSr4pCovB.uPpRqsovnRr2pH.uPpQqtovmSjBrN' +
    'pO.uPpQquoumSiCrKpSoWB.uPpPqvoulSrtpUoWD.uPpOqxoukSrnpboWD.uQpMqyoujTbCrJpdoWDHB.uQpMqzouhTrlpfoXD.uPpNq0oth' +
    'TrkphoYD.uPpNq0otgUrfBCpjoZD.uPpMq2osgTripkBBoZD.uPpKq5orgTrfpoBBBB.uPpJq6osfTrfps.uPpEBEq6osgRrgps.uOo_rFos' +
    'gRrgps.uOo-rGoshQrgps.uOo9rHoshPrgpv.uOo5DBrHoshPrgpv.uOo3rNoshPrgpx.uOo2rOoriOrhpy.uOo1rQopkNrhpz.uOozrSonm' +
    'Mrjpz.uOoyrTokoCKrkpzCB.uOowrVoioGErppzBB.uNoxrVogsdp0.uNoxrWofsZBBBCpz.uNoxrWofsaDBp0.uNowrXogsZBBp1.uNowrY' +
    'ofsap2.uNoxrXofsbp2.ryBpxoyrXoesdp2.uMoyrXoesdp1.uMoxrZodsdp1.uMoyrZobsfp1.uLoyraobsfp1.uLoyrcoZsgp0.uLoxreo' +
    'Xshp0.uKoxrgoVsjpz.uKowrhoTslpz.uLourjoRsnpx.uLotrkoRsnpx.uLotrkoQsopx.uKotrmoOsppx.uJoqDBrmoOsppw.uJoqCBroo' +
    'Msqpw.uJopCCrooLsspv.uJopBCrqoKsspv.uKomDBrsoIsupu.uKomCBruoFsxoPIot.uKolBBrwoEsyoLOor.uKolryoDszoIVom.uKolr' +
    'yoCs0oAhoi.uKokrzoBs1mkog.uKoNBWrxoBs3kmOBoP.uJoNBWrzns4ioANCoP.uJojr1ks5ioDKDoO.tsBcoir3hs5BBhoFJDoN.uJohr4' +
    'ds9XFGoHGEoO.uIoOBSr4BBOJBtBSoXEFoP.uIoOCRr7KtQQoXEFCBoL.uIoPFMr-DtWMoaDGCCoJowB.uHoSGBDCyEIodCGBDoJoxB.uHoT' +
    'ziDDoJoyD.uGoVzmoJozF.uGoVziBDBCoFo1E.uFoWzfGFoEo2D.uFoWzroDo3DCB.uFoYzqoBo4D.uEoZzqoBo5C.uDoazqoBo6BDB.uDoa' +
    'zqoBo6DBC.uBobzsoAo7F.uBoazumo8FIC.uCoYzvfpDIDE.uCoYzyOCKpFO.uCoWz5ICKpGO.uCoTz_EGGpGP.uCoFBI0RBpIO.uDoE0aBp' +
    'FOCB.uDoF2HN.uDoF2JL.uCoF0QBPBpDJ.uBoF0iBpEG.uBoF0iCpDG.uBoG2DBKF.uAjDJ0UDIDo4DDBEF.uAjGD0XGBHo3ECBBBCF.uBj0' +
    'fOo3IDE.uBDBBBd0gNo2J.uABEf0gNo1L.uACEeEB0cLo1L.t_DDhCC0bLo1K.t_CEgCD0bMozK.t_DDg0hHCBozK.t_CDh0iHBBoxL.uEg0' +
    'kEo0L.uEf2DN.t_CCg2CMCB.uDg1-N.uABCBBe19N.t-CCg1-N.t-DDe17Q.t_CBc1-Q.t-BFY2BP.t9CCa2AQ.t8FBY2AR.t8e2BO.t7f2H' +
    'H.t5CBf2JB.t_dt6BvgC.t_h1_B.t-j.t-j.t8BBj.t6DBDBe.t6BBi.t5CEd.t6hv4B.t6EBbv5DDB.t6ECZv6FBB.t7BBBBav6BCD.t9BB' +
    'WBD.t7CBY.t9BBV.t6BCEBS2EB.t8EBS.t-V.t7DCUjBCBBC.t_UkDCF.t8BBBCDCPhDBE.t8BEBBTfCCD.t_T.uACBCFFCCBB.uCHCCCI.u' +
    'BBCDDCCIwQB.uFHDBCG.uCEBFFH.uDBBCGBBL.uIEBBCMpNE.uMBBBBCBLpPC.uKWpOCzjB.uKCHCEKCB.uOBBGBF.uSBBD.uXBCB.uZB';

  var rows = 0;
  var bits = null;

  function unpack() {
    var values = {};
    for (var a = 0; a < ALPHABET.length; a++) {
      values[ALPHABET.charAt(a)] = a;
    }
    var lines = DATA.split('.');
    rows = lines.length;
    bits = new Uint8Array(Math.ceil(rows * COLUMNS / 8));
    for (var row = 0; row < rows; row++) {
      var line = lines[row];
      var cell = row * COLUMNS;
      var land = false;
      for (var i = 0; i < line.length; i++) {
        var length = values[line.charAt(i)];
        if (length >= 40) {
          i++;
          length = 40 + (length - 40) * 64 + values[line.charAt(i)];
        }
        if (land) {
          for (var end = cell + length; cell < end; cell++) {
            bits[cell >> 3] |= 1 << (cell & 7);
          }
        } else {
          cell += length;
        }
        land = !land;
      }
    }
  }

  function isLand(lat, lon) {
    if (!bits) {
      unpack();
    }
    var row = Math.floor((TOP - lat) / STEP);
    if (row < 0 || row >= rows) {
      return false;
    }
    var column = Math.floor((lon + 180) / STEP) % COLUMNS;
    var cell = row * COLUMNS + (column < 0 ? column + COLUMNS : column);
    return (bits[cell >> 3] >> (cell & 7) & 1) === 1;
  }

  var LandMap = { isLand: isLand };

  if (typeof module === 'object' && module.exports) {
    module.exports = LandMap;
  }
  if (global) {
    global.Strekoza = global.Strekoza || {};
    global.Strekoza.LandMap = LandMap;
  }
})(typeof window === 'undefined' ? null : window);
